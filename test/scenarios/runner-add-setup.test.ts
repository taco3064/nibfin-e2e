// runner-add-setup on the direct route: nibfin-host, its slots and its registration with the Worker.
import { equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { readHostState } from '../../src/host/hoststate.ts';
import type { Outcome, RunContext } from '../../src/types.ts';
import { hostRun, runnerAddSetup, slotsLine, waitConnected, workerListing } from '../../scenarios/management/runner-add-setup.ts';
import { readHostStatus } from '../../scenarios/lib/host-status.ts';
import { withFastClock } from '../host/fakes.ts';
import { contextOf, recordGist, setup } from './kit.ts';
import { TCP_HEADER, WORKER, socketRow } from './nibfin-host.ts';

type Harness = ReturnType<typeof setup>;

test('the connection wait re-reads until nibfin-host is connected and the Worker lists it online', async () => {
  const h = setup();
  const link = h.nibfin.link;
  h.nibfin.link = { state: 'connecting' };
  const sleep = h.kit.sleep;
  let sleeps = 0;
  h.kit.sleep = async (ms) => {
    if (++sleeps === 3) h.nibfin.link = link;
    await sleep(ms);
  };
  const r = await waitConnected(h.kit);
  equal(r.problem, undefined);
  equal(sleeps, 3);
  equal(r.status.nibfinHost?.link?.state, 'connected');
});

test('a connection that never comes names nibfin-host, the hosts of the Worker and the latest harness restart', async () => {
  const h = setup();
  h.nibfin.link = { state: 'key-refused' };
  h.nibfin.others = [{ name: 'other', online: false }];
  const none = await waitConnected(h.kit);
  equal(
    none.problem,
    'nibfin-host is not connected to its Worker after 300 s: its link to the Worker is key-refused; ' +
      'nibfin-host desk-1a2b3c4d: service active, link key-refused, concurrent jobs 2 (0 busy) on scripted, jobs none; ' +
      `the Worker ${WORKER} lists as online the host desk-1a2b3c4d; its hosts: desk-1a2b3c4d (online), other (offline); ` +
      'no harness restart of nibfin-host was recorded before this check',
  );
  const facts = h.kit.facts;
  const providerRestart = { provider: 'scripted', slots: [], restartedAt: 'T1', settledAt: 'T2' };
  h.kit.facts = (id) => (id === 'nibfin' ? { ...facts(id), providerRestart } : undefined);
  match((await waitConnected(h.kit)).problem ?? '', /; the nibfin step last restarted nibfin-host \(to scripted\) at T1 and it was connected at T2$/);
});

test('a connected host the Worker does not list, or a list that cannot be read, is not connected', async () => {
  const h = setup();
  h.nibfin.revoked = true;
  h.nibfin.statusError = undefined;
  match((await waitConnected(h.kit)).problem ?? '', /after 300 s; .*the hosts of the Worker .* could not be read: host_missing/);
  const other = setup();
  const status = await readHostStatus(other.kit.ghNibfin);
  (status.workers[0] as { hosts: unknown }).hosts = [{ name: 'other', online: true }];
  const listing = workerListing(status);
  equal(listing.online, undefined);
  equal(listing.text, `the Worker ${WORKER} does not list the host desk-1a2b3c4d; its hosts: other (online)`);
  status.workers = [];
  match(workerListing(status).text, /^status lists no Worker at https:\/\/nibfin-1\.test\.workers\.dev \(Workers listed: none\)$/);
});

test('a failed status read ends the connection wait at once', async () => {
  const h = setup({ respond: (argv) => (argv[2] === 'status' ? { code: 1, stderr: 'boom' } : undefined) });
  await rejects(waitConnected(h.kit), /gh nibfin status --json exited 1: stderr: boom/);
  equal(h.calls.length, 1);
});

test('the slot count is the value of the last slots: line', () => {
  equal(slotsLine('plan\r\nslots: 4\r\nworker: w\r\n'), '4');
  equal(slotsLine('slots: 1\n  slots: 4 of 5\n'), '4 of 5');
  equal(slotsLine('worker: w\n'), undefined);
});

const UNIT = 'nibfin-host-1-e2e.service';
const SHOWN = 'ActiveState=active\nUnitFileState=generated\nWantedBy=default.target\n';

/** Runs the scenario on a correct Linux host with four slots, which `change` may alter; `gistWorker` null leaves the account without a gist. */
async function run(
  change: (h: Harness, o: { show: string; cat: string; gistWorker: string | null; facts: Record<string, unknown>; noPodman: () => void }) => void = () => {},
): Promise<Outcome> {
  const o = { show: SHOWN, cat: '', gistWorker: WORKER as string | null, facts: {} as Record<string, unknown>, noPodman: () => {} };
  const h = setup({
    runners: 4,
    respond: (argv, options) => {
      const a = argv.join(' ');
      if (a.startsWith('systemctl --user list-unit-files')) return { stdout: `${UNIT} generated\n` };
      if (a.startsWith('systemctl --user show')) return { stdout: o.show };
      if (a === `systemctl --user cat ${UNIT}`) return { stdout: o.cat };
      if (argv[0] === 'loginctl') return { stdout: 'yes\n' };
      if (argv[0] === 'which') return { stdout: `/usr/bin/${argv[1]}\n` };
      if (a === 'gh nibfin runner add --help') return { stdout: 'Flags:\n      --count int   slots to add (default 2)\n' };
      if (argv[3] === 'add' && options.env?.PATH) {
        o.noPodman();
        return { code: 1, stderr: 'podman_missing: install Podman' };
      }
      return undefined;
    },
  });
  const ctx: RunContext = contextOf(h);
  ctx.ghNibfin = (args, options = {}) => h.kit.exec(['gh', 'nibfin', ...args], { env: options.env });
  const now = await readHostState(hostRun(ctx), 'linux');
  const command = (line: string, stdout = '') => ({ args: line.split(' '), code: 0, stdout, stderr: '' });
  o.facts = {
    commands: [command('runner add claude --count 4 --yes', 'slots: 4\n'), command('init --yes'), command('init -R o/peer --yes')],
    hostBefore: { ...now, units: [], linger: 'no' },
    runnerAddDir: '/home/me',
  };
  change(h, o);
  if (o.gistWorker !== null) recordGist(h, o.gistWorker);
  const facts = ctx.facts;
  ctx.facts = (id) => (id === 'nibfin' ? { ...facts(id), ...o.facts } : undefined);
  return withFastClock(() => runnerAddSetup.run(ctx));
}

/** The `runner add` the nibfin step recorded. */
const addRecord = (o: { facts: Record<string, unknown> }) => (o.facts.commands as ExecResult[])[0] as ExecResult;

test('runner-add-setup passes on an installed, connected nibfin-host without any open port', async () => {
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /^runner add in \/home\/me installed nibfin-host desk-1a2b3c4d, which is connected to the account's Worker https:\/\/nibfin-1\.test\.workers\.dev with 4 slots .*; it needed no Cloudflare login and the Worker is the one the owner's gist names;/);
  // A final slash makes no difference to the Worker's URL.
  equal((await run((_h, o) => (o.gistWorker = `${WORKER}/`))).status, 'passed');
  // systemd may not report who wants the unit; its own text does.
  equal((await run((_h, o) => Object.assign(o, { show: SHOWN.replace('default.target', ''), cat: '[Install]\nWantedBy=default.target\n' }))).status, 'passed');
});

test('each difference fails its own rule and names what was read', async () => {
  type Change = Parameters<typeof run>[0];
  const cases: [string, Change, RegExp][] = [
    ['another Worker', (_h, o) => (o.gistWorker = 'https://nibfin-1.else.workers.dev'), /^R5\.29: nibfin-host uses the Worker https:\/\/nibfin-1\.test\.workers\.dev, but the account's record gist names https:\/\/nibfin-1\.else\.workers\.dev; R5\.89: runner add claude --count 4 --yes: host\.nibfinHost\.worker of gh nibfin status --json is https:\/\/nibfin-1\.test\.workers\.dev, but workerUrl in the owner's gist is https:\/\/nibfin-1\.else\.workers\.dev$/],
    ['gist without a Worker', (_h, o) => (o.gistWorker = ''), /^R5\.29: .*; R5\.89: the Worker of runner add claude --count 4 --yes cannot be compared: the owner's gist names no Worker: nibfin-worker-1\.json: workerUrl is missing or empty$/],
    ['no gist', (_h, o) => (o.gistWorker = null), /^R5\.29: worker gist: GET \/gists listed 0 gist\(s\) for owner .*; R5\.89: the Worker of runner add claude --count 4 --yes cannot be compared with the owner's gist: worker gist: GET \/gists listed 0 gist\(s\)/],
    ['login on stdout', (_h, o) => addRecord(o).stdout = 'Approve the Cloudflare sign-in\nslots: 4\n', /^R5\.89: runner add claude --count 4 --yes shows a Cloudflare login in the line "Approve the Cloudflare sign-in"; it must find the Worker without one: Approve the Cloudflare sign-in\nslots: 4$/],
    ['login on stderr', (_h, o) => addRecord(o).stderr = 'run wrangler login\n', /^R5\.89: runner add claude --count 4 --yes shows a Cloudflare login in the line "run wrangler login"; .*slots: 4 \| run wrangler login$/],
    ['no record of runner add', (_h, o) => void (o.facts.commands as unknown[]).shift(), /R5\.89: the nibfin step recorded no output of runner add claude --count 4 --yes, so whether it needed a Cloudflare login is unknown; its first command: init --yes$/],
    ['runner add failed', (_h, o) => (addRecord(o).code = 1), /R5\.89: runner add claude --count 4 --yes, run with no Cloudflare credential, exited 1: slots: 4$/],
    ['unit before runner add', (_h, o) => ((o.facts.hostBefore as { units: unknown }).units = [{ name: UNIT, state: 'generated' }]), /^R5\.29: the host already had nibfin-host-1-e2e\.service \(generated\) before runner add/],
    ['no directory', (_h, o) => delete o.facts.runnerAddDir, /^R5\.29: runner add exited 0 in a directory that was not recorded/],
    ['slots line', (_h, o) => addRecord(o).stdout = 'slots: 2\n', /^R5\.26: runner add claude --count 4 printed slots: 2, expected slots: 4$/],
    ['slots in status', (h) => h.nibfin.install({ scripted: 3 }), /^R5\.26: status reports 3 slot\(s\) after runner add claude --count 4, expected 4; nibfin-host desk-/],
    ['slots without Podman', (h, o) => (o.noPodman = () => h.nibfin.install({ claude: 1, scripted: 4 })), /^R5\.27: runner add without Podman changed the slots from scripted 4 to claude 1, scripted 4; /],
    ['unit state', (_h, o) => (o.show = 'ActiveState=failed\nUnitFileState=\nWantedBy=\n'), /^R5\.15: nibfin-host-1-e2e\.service has ActiveState=failed, expected active; R5\.15: .* has UnitFileState=\(empty\), expected generated; R5\.15: .* does not start at login: .*WantedBy=\(none\), expected default\.target$/],
    ['published port', (h) => (h.nibfin.portBindings = { '80/tcp': [{ HostIp: '', HostPort: '8080' }] }), /^R6\.33: the container nibfin-host-1-e2e publishes 80\/tcp on \*:8080;/],
    ['listening port', (h) => (h.nibfin.sockets['/proc/net/tcp'] = `${TCP_HEADER}\n${socketRow('00000000:1F90', '0A')}\n`), /^R6\.33: the container nibfin-host-1-e2e \(network mode slirp4netns\) listens on 0\.0\.0\.0:8080;/],
    ['unreadable table', (h) => (h.nibfin.sockets['/proc/net/tcp'] = ''), /^R6\.33: podman exec nibfin-host-1-e2e cat \/proc\/net\/tcp printed no table of sockets/],
    ['host network', (h) => (h.nibfin.network = 'host'), /^precondition not reached: whether nibfin-host listens on a port \(R6\.33\): the container nibfin-host-1-e2e has network mode host/],
  ];
  for (const [name, change, want] of cases) {
    const out = await run(change);
    equal(out.status, 'failed', name);
    match(out.reason, want, name);
  }
});
