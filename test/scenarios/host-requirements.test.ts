import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { RunContext } from '../../src/types.ts';
import type { HostFs } from '../../scenarios/management/host-requirements.ts';
import {
  changedSince,
  hostRequirements,
  mountsVolume,
  newEntries,
  packageEntries,
  runsHost,
  stageImages,
} from '../../scenarios/management/host-requirements.ts';
import { jobImagesOf } from '../../scenarios/lib/observed.ts';
import { EXEC, setup } from './kit.ts';
import { jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';

type Entry = { ctimeMs: number; dir?: boolean };

/** An in-memory host: paths to entries; directories list their direct children. */
function memFs(entries: Record<string, Entry>): HostFs & { entries: Record<string, Entry> } {
  const children = (dir: string) =>
    Object.keys(entries)
      .filter((p) => p !== dir && p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'))
      .map((p) => p.slice(dir.length + 1));
  return {
    entries,
    lstat: (p) => (entries[p] ? { ctimeMs: entries[p].ctimeMs, dir: entries[p].dir === true } : undefined),
    readdir: (p) => (entries[p]?.dir ? children(p).sort() : undefined),
  };
}

test("host requirements: only nibfin host run is nibfin-host's command", () => {
  for (const c of [['nibfin', 'host', 'run'], ['/usr/local/bin/nibfin', 'host', 'run'], ['/run/podman-init', '--', 'nibfin', 'host', 'run']])
    equal(runsHost(c), true, c.join(' '));
  for (const c of [['nibfin', 'host', 'log'], ['nibfin', 'host', 'run', 'x'], ['xnibfin', 'host', 'run'], []])
    equal(runsHost(c), false, c.join(' '));
});

test('host requirements: each stage with another image, and each read that is missing, is named', () => {
  const at = (stage: string, image?: string) => ({ container: `${stage}-0123456789`, stage, ...(image ? { image } : {}) });
  deepEqual(stageImages([at('route', 'a'), at('shape', 'a'), at('finish', 'a')], 'a'), { other: [], unread: [] });
  deepEqual(stageImages([at('route', 'b'), at('shape', 'a')], 'a'), {
    other: ['route container route-012345 runs b'],
    unread: ['no finish container'],
  });
  deepEqual(stageImages([at('route'), at('finish', 'a')], 'a').unread, ['route container route-012345 names no image']);
});

test('host requirements: changes since runner add are found by ctime, with the exact paths', () => {
  const fs = memFs({
    '/h/.claude': { ctimeMs: 5, dir: true },
    '/h/.claude/settings.json': { ctimeMs: 5 },
    '/h/.claude/sub': { ctimeMs: 5, dir: true },
    '/h/.claude/sub/.credentials.json': { ctimeMs: 20 },
    '/bin': { ctimeMs: 20, dir: true },
    '/bin/old': { ctimeMs: 5 },
    '/bin/new': { ctimeMs: 20 },
    '/npm': { ctimeMs: 5, dir: true },
    '/npm/old': { ctimeMs: 5 },
    '/npm/@s': { ctimeMs: 5, dir: true },
    '/npm/@s/core': { ctimeMs: 20 },
  });
  deepEqual(changedSince(fs, ['/h/.claude', '/h/.claude.json'], 10), ['/h/.claude/sub/.credentials.json']);
  deepEqual(changedSince(fs, ['/h/.claude'], 4), [
    '/h/.claude',
    '/h/.claude/settings.json',
    '/h/.claude/sub',
    '/h/.claude/sub/.credentials.json',
  ]);
  // Only entries count, not the directory's own ctime; a missing directory has none.
  deepEqual(newEntries(fs, ['/bin', '/missing'], 10), ['/bin/new']);
  deepEqual(packageEntries(fs, '/npm'), ['/npm/@s', '/npm/@s/core', '/npm/old']);
  deepEqual(mountsVolume([{ source: 'nibfin-home-claude', destination: '/home' }], 'nibfin-home-claude'), true);
  deepEqual(
    mountsVolume(
      [{ source: '/h/.local/share/containers/storage/volumes/nibfin-home-claude/_data', destination: '/home' }],
      'nibfin-home-claude',
    ),
    true,
  );
  deepEqual(
    mountsVolume(
      [
        { source: '/h/.claude', destination: '/home' },
        { source: 'nibfin-home-claude-x', destination: '/x' },
      ],
      'nibfin-home-claude',
    ),
    false,
  );
});

test('host requirements: job images are taken from every inspected start, in order', () => {
  const projections = new Map([
    ['a', { imageName: 'i1' }],
    ['b', undefined],
  ]) as unknown as Parameters<typeof jobImagesOf>[0]['projections'];
  deepEqual(
    jobImagesOf({
      events: [
        { kind: 'start', id: 'a', labels: {} },
        { kind: 'died', id: 'a', labels: {} },
        { kind: 'start', id: 'b', labels: {} },
      ],
      projections,
    }),
    ['i1', '(not inspected)'],
  );
});

const DIGEST = 'sha256:' + 'd'.repeat(64);
const REF = `ghcr.io/taco3064/nibfin@${DIGEST}`;
const BEFORE = {
  platform: 'linux',
  units: [{ name: 'a.service', state: 'enabled' }],
  linger: 'no',
  systemFiles: [],
  readAt: 1000,
  pathDirs: ['/usr/bin', '/bin'],
};

const host = () =>
  memFs({
    '/usr/bin': { ctimeMs: 10, dir: true },
    '/usr/bin/podman': { ctimeMs: 10 },
    '/bin': { ctimeMs: 10, dir: true },
    '/usr/local/bin': { ctimeMs: 10, dir: true },
    '/usr/lib/node_modules': { ctimeMs: 10, dir: true },
    '/usr/lib/node_modules/npm': { ctimeMs: 10 },
  });

/** The observed fixture's containers in Podman's event log. */
const fixture = (): FakeContainer[] =>
  ['route', 'shape', 'deliver', 'review', 'finish'].map((stage, i) => ({
    id: `${stage}0123456789`,
    repo: EXEC,
    issue: 7,
    job: jobId(i + 1),
    stage,
    startedAt: 2000 + i * 10,
    endedAt: 2005 + i * 10,
  }));

function scenario(fs: HostFs, opts: { observed?: Record<string, unknown> } = {}) {
  const h = setup({
    respond: (argv) => {
      const a = argv.join(' ');
      if (a === 'podman --version') return { stdout: 'podman version 4.9.3\n' };
      if (a === 'which podman') return { stdout: '/usr/bin/podman\n' };
      if (a.startsWith('podman volume inspect')) return { stdout: '[]' };
      if (a === 'npm root -g') return { stdout: '/usr/lib/node_modules\n' };
      if (a.startsWith('python3')) return { stdout: '/h/.local/lib/python3.12/site-packages\n' };
      return undefined;
    },
  });
  h.nibfin.containers = fixture();
  const observed = {
    repo: EXEC,
    issue: 7,
    provider: 'claude',
    projection: {
      imageName: REF,
      memory: 1,
      nanoCpus: 1,
      cpuQuota: 0,
      pidsLimit: 1,
      mounts: [
        { source: 'nibfin-home-claude', destination: '/home/nibfin' },
        { source: 'nibfin-tools', destination: '/opt/tools' },
      ],
    },
    jobImages: [REF, REF, REF],
    loginAfter: {
      exists: true,
      hasToken: true,
      enableAllProjectMcpServers: true,
      sandboxEnabled: false,
      keys: ['env'],
    },
    shapeLog: { imageRef: REF, init: [], job: 'job-1', host: 'desk-1' },
    ...opts.observed,
  };
  h.kit.env = { HOME: '/h', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/1001' };
  h.kit.facts = (id) =>
    id === 'nibfin' ? { imageDigest: DIGEST, hostBefore: BEFORE } : id === 'observed-job' ? observed : undefined;
  const s = hostRequirements(() => h.kit, fs, '/h');
  return { h, run: () => s.run({} as RunContext) };
}

test('host-requirements passes on a host with only Podman, nibfin-host and the login volume', async () => {
  const { h, run } = scenario(host());
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /nibfin-host nibfin-host-1\.service, container c10+; volume nibfin-home-claude \(claude\)/);
  match(out.reason, /the login volume holds the Claude CLI login \(settings\.json exists, token set\)/);
  ok(!/not exercised/.test(out.reason), out.reason);
  // Only reads, none of which takes the container's environment.
  const commands = h.calls.map((c) => c.argv.join(' '));
  const reads = [
    /^gh nibfin status --json$/,
    /^systemctl --user show /,
    /^cat \/proc\/600\/cgroup$/,
    /^podman (--version|events --format json --stream=false|volume inspect|container inspect --format) ?/,
    /^which podman$/,
    /^npm root -g$/,
    /^python3 -m site --user-site$/,
  ];
  deepEqual(commands.filter((c) => !reads.some((r) => r.test(c))), []);
  ok(!commands.some((c) => /\.Config|\.Env/.test(c)));
});

test('host-requirements fails naming each change on the host and each other mount', async () => {
  const fs = host();
  // A Core-like program and package after runner add, and a credential file on the host.
  fs.entries['/usr/local/bin/core'] = { ctimeMs: 3000 };
  fs.entries['/usr/lib/node_modules/@x'] = { ctimeMs: 10, dir: true };
  fs.entries['/usr/lib/node_modules/@x/core'] = { ctimeMs: 3000 };
  fs.entries['/h/.claude'] = { ctimeMs: 3000, dir: true };
  fs.entries['/h/.claude/.credentials.json'] = { ctimeMs: 3000 };
  const { run } = scenario(fs, {
    observed: {
      jobImages: [REF, REF],
      projection: { ...projection('/h/.claude'), mounts: [{ source: '/h/.claude', destination: '/home/nibfin/.claude' }] },
    },
  });
  const out = await run();
  equal(out.status, 'failed');
  for (const want of [
    /Podman reported the Shape, Deliver and Review Job containers \(observed: 2 Job containers\)/,
    /the Shape Job mounts the Podman volume nibfin-home-claude/,
    /no Job mount comes from a host CLI home \(observed: \/h\/\.claude\)/,
    /changed: \/h\/\.claude, \/h\/\.claude\/\.credentials\.json/,
    /host program directories after runner add \(observed: looked in 4 directories \(\/usr\/bin, \/bin, \/h\/\.local\/bin, \/usr\/local\/bin\); new: \/usr\/local\/bin\/core\)/,
    /looked in \/usr\/lib\/node_modules; new: \/usr\/lib\/node_modules\/@x\/core/,
  ])
    match(out.reason, want);
  ok(!/R5\.7/.test(out.reason), out.reason);
});

/** The failed reason after `change` was made to a host that passes. */
async function failure(change: (s: ReturnType<typeof scenario>) => void, observed: Record<string, unknown> = {}) {
  const s = scenario(host(), { observed });
  change(s);
  const out = await s.run();
  equal(out.status, 'failed', out.reason);
  return out.reason;
}

test('host-requirements fails under R5.9 when nibfin-host is stopped, missing or not the container of its service', async () => {
  const stopped = await failure(({ h }) => (h.nibfin.service = 'inactive'));
  match(stopped, /R5\.9: gh nibfin status reports nibfin-host installed with an active service \(observed: nibfin-host desk-1a2b3c4d: service inactive/);
  match(stopped, /the user service nibfin-host-1\.service is active \(observed: ActiveState=inactive/);
  match(stopped, /container can be read \(observed: podman container inspect nibfin-host-1 exited 125: .*no such container/);

  const missing = await failure(({ h }) => {
    const { ghNibfin } = h.nibfin;
    h.nibfin.ghNibfin = (args) => {
      const r = ghNibfin.call(h.nibfin, args);
      const status = JSON.parse(r.stdout) as { host: { nibfinHost: unknown } };
      status.host.nibfinHost = { installed: false, slots: [], jobs: [] };
      return { ...r, stdout: JSON.stringify(status) };
    };
  });
  match(missing, /R5\.9: .*\(observed: nibfin-host is not installed/);
  match(missing, /R5\.7: gh nibfin status reports the installed image \(observed: no image, expected/);

  const outside = await failure(({ h }) => (h.nibfin.cgroup = '0::/user.slice/user-1001.slice/session-3.scope\n'));
  match(outside, /R5\.9: .*process 600 of the container nibfin-host-1 is in cgroup \/user\.slice\/user-1001\.slice\/session-3\.scope, expected one below \/user\.slice\/\S+nibfin-host-1\.service/);

  const other = await failure(({ h }) => (h.nibfin.inspected = { args: ['host', 'log'] }));
  match(other, /^[^;]*; .*R5\.9: the container nibfin-host-1 runs nibfin host run \(observed: nibfin host log\)$/);
});

test('host-requirements fails under R5.7 naming the container or stage and both images', async () => {
  const OTHER = `ghcr.io/taco3064/nibfin@sha256:${'e'.repeat(64)}`;
  const host7 = await failure(({ h }) => (h.nibfin.image = OTHER));
  match(host7, new RegExp(`R5\\.7: gh nibfin status reports the installed image \\(observed: ${OTHER}, expected ${REF}\\)`));
  match(host7, new RegExp(`R5\\.7: the container nibfin-host-1 runs the installed image \\(observed: ${OTHER}, expected ${REF}\\)`));
  ok(!/R5\.9:/.test(host7.replace(/^.*?exercised[^;]*; /, '')), host7);

  const jobs = ['Shape', 'Deliver', 'Review'].map((stage) => ({ stage, id: stage }));
  const agent = await failure(() => {}, { jobImages: [REF, OTHER, REF], jobs });
  match(agent, new RegExp(`R5\\.7: every agent Job container .*expected ${REF}; other images: Deliver runs ${OTHER}`));
  match(agent, new RegExp(`R5\\.9: each Job uses the Core in the image .*other images: Deliver runs ${OTHER}`));

  const route = await failure(({ h }) => ((h.nibfin.containers[0] as FakeContainer).image = OTHER));
  match(route, new RegExp(`R5\\.7: every container of the observed fixture.*expected ${REF}; route container route0123456 runs ${OTHER}`));
  match(route, /R5\.9: each Job uses the Core in the image/);

  match(await failure(() => {}, { shapeLog: { init: [], job: 'job-1' } }), /R5\.7: the Job log names the installed image \(observed: no "Nibfin image:" line/);
});

test('host-requirements does not pass when the event log no longer shows a stage of the observed Issue', async () => {
  const gone = await failure(({ h }) => {
    // Another Issue's finish is not the observed one's.
    (h.nibfin.containers[4] as FakeContainer).issue = 8;
  });
  match(gone, /R5\.7: every container.*not reachable in podman events of o\/exec#7 since 1970-01-01T00:00:01\.000Z: no finish container/);
  ok(!/R5\.9:/.test(gone), gone);
  match(await failure(() => {}, { issue: undefined }), /not reachable: the observed-job facts name no Issue/);
});

test('host-requirements fails at once when the host state before runner add lacks the read time', async () => {
  const { h, run } = scenario(host());
  h.kit.facts = (id) =>
    id === 'nibfin' ? { imageDigest: DIGEST, hostBefore: { ...BEFORE, readAt: undefined } } : undefined;
  const out = await run();
  equal(out.status, 'failed');
  match(out.reason, /R5\.9: the host state before runner add has a read time/);
  equal(h.calls.length, 0);
});

const projection = (source: string) => ({
  imageName: REF,
  memory: 1,
  nanoCpus: 1,
  cpuQuota: 0,
  pidsLimit: 1,
  mounts: [
    { source, destination: '/nibfin/home' },
    { source: 'nibfin-tools', destination: '/opt/tools' },
  ],
});

const noToken = {
  exists: false,
  hasToken: false,
  enableAllProjectMcpServers: undefined,
  sandboxEnabled: undefined,
  keys: [],
};

test('host-requirements on scripted expects the scripted home volume and does not exercise the Claude login', async () => {
  const { h, run } = scenario(host(), {
    observed: { provider: 'scripted', projection: projection('nibfin-home-scripted'), loginAfter: noToken },
  });
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /volume nibfin-home-scripted \(scripted\)/);
  match(out.reason, /R5\.9: the Shape Job mounts the Podman volume nibfin-home-scripted/);
  match(
    out.reason,
    /R5\.9: the login volume holds the Claude CLI login: not exercised: the observed Jobs ran on scripted, not Claude \(Proposal R8\.27\)/,
  );
  // The not-exercised check is named once and never reported as held.
  equal(out.reason.match(/holds the Claude CLI login/g)?.length, 1);
  // The host-CLI checks still run.
  match(out.reason, /no Job mount comes from a host CLI home/);
  match(out.reason, /no CLI credential or config file appeared or changed on the host after runner add/);
  const inspects = h.calls.filter((c) => c.argv[0] === 'podman' && c.argv[1] === 'volume').map((c) => c.argv.join(' '));
  deepEqual(inspects, ['podman volume inspect nibfin-home-scripted']);
});

test('host-requirements on scripted fails naming the expected volume, its provider and the observed mounts', async () => {
  const out = await scenario(host(), {
    observed: { provider: 'scripted', projection: projection('nibfin-home-claude'), loginAfter: noToken },
  }).run();
  equal(out.status, 'failed');
  match(
    out.reason,
    /R5\.9: the Shape Job mounts the Podman volume nibfin-home-scripted \(observed: expected nibfin-home-scripted for provider scripted; mounts: nibfin-home-claude:\/nibfin\/home, nibfin-tools:\/opt\/tools\)/,
  );
  match(out.reason, /not exercised: the observed Jobs ran on scripted/);
});

test('host-requirements on Claude fails when the login volume holds no token', async () => {
  const out = await scenario(host(), { observed: { loginAfter: noToken } }).run();
  equal(out.status, 'failed');
  match(out.reason, /R5\.9: the login volume holds the Claude CLI login \(observed: settings\.json missing, token unset\)/);
});

test('host-requirements fails naming a missing provider and still runs the host-CLI checks', async () => {
  const { h, run } = scenario(host(), { observed: { provider: undefined } });
  const out = await run();
  equal(out.status, 'failed');
  match(out.reason, /volume unknown \(no provider\)/);
  match(
    out.reason,
    /R5\.9: the observed-job facts name the provider the Jobs ran on \(observed: no provider in the observed-job facts \(absent\)\)/,
  );
  ok(!h.calls.some((c) => c.argv[0] === 'podman' && c.argv[1] === 'volume'));
  ok(!/holds the Claude CLI login/.test(out.reason), out.reason);
});
