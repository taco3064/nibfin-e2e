// runner-add-setup on the direct route: nibfin-host, its slots and its registration with the Worker.
import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { STAGING_WORKER_URL } from '../../src/host/config.ts';
import { readHostState } from '../../src/host/hoststate.ts';
import type { Outcome, RunContext } from '../../src/types.ts';
import {
  autoJobs,
  autoJobsAccepted,
  automaticNotReached,
  defaultLimitKB,
  hostRun,
  parseBudget,
  printedValue,
  runnerAddSetup,
  sameLimit,
  waitConnected,
  workerListing,
} from '../../scenarios/management/runner-add-setup.ts';
import { parseHostStatus, readHostStatus } from '../../scenarios/lib/host-status.ts';
import { withFastClock } from '../host/fakes.ts';
import { contextOf, setup } from './kit.ts';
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

test('station add prints its read-back as key: value lines; the last one counts', () => {
  equal(printedValue('plan\r\njobs: 4\r\njobsAuto: false\r\nworker: w\r\n', 'jobs'), '4');
  equal(printedValue('plan\r\njobs: 4\r\njobsAuto: false\r\n', 'jobsAuto'), 'false');
  equal(printedValue('jobs: 1\n  jobs: 4\n', 'jobs'), '4');
  equal(printedValue('worker: w\n', 'jobs'), undefined);
});

const GIB_KB = 1024 * 1024;
/** The `host.memory` status prints for a 16 GiB host. */
const mem = (kind: string, limitKB: number, slice?: string) => ({ totalKB: 16 * GIB_KB, availableKB: 0, budget: { kind, limitKB, usedKB: 0, ...(slice ? { slice } : {}) } });

test('the R6.2 default limit and the R5.79 automatic count, with their clamps and the page the kernel rounds down', () => {
  equal(defaultLimitKB(16 * GIB_KB), 12 * GIB_KB);
  // 25% is above 4 GiB from 16 GiB up; below that the reserve is 4 GiB.
  equal(defaultLimitKB(32 * GIB_KB), 24 * GIB_KB);
  equal(defaultLimitKB(8 * GIB_KB), 4 * GIB_KB);
  equal(sameLimit(12 * GIB_KB - 3, 12 * GIB_KB), true);
  equal(sameLimit(12 * GIB_KB - 5, 12 * GIB_KB), false);
  equal(autoJobs(12 * GIB_KB, 1), 5);
  equal(autoJobs(3 * GIB_KB, 1), 1, 'at least 1');
  equal(autoJobs(2 * GIB_KB, 5), 1);
  equal(autoJobs(500 * GIB_KB, 1), 64, 'at most 64');
  // A limit rounded down just below a 2 GiB step also accepts the count the exact limit gives.
  deepEqual(autoJobsAccepted(12 * GIB_KB - 1, 1), [4, 5]);
  deepEqual(autoJobsAccepted(12 * GIB_KB, 1), [5]);
});

test('the budget read from status names a missing or malformed field', () => {
  const doc = (memory: unknown, nibfinHost: unknown = { verification: { total: 1, busy: 0 } }) => JSON.stringify({ host: { memory, nibfinHost } });
  deepEqual(parseBudget(doc({ totalKB: 10, budget: { kind: 'slice', limitKB: 7, slice: 'nibfin.slice' } })), {
    totalKB: 10, kind: 'slice', limitKB: 7, slice: 'nibfin.slice', verification: 1,
  });
  equal(parseBudget(doc({ totalKB: 10, budget: { kind: 'none', limitKB: 10 } }, {})).verification, undefined);
  throws(() => parseBudget(JSON.stringify({ host: {} })), /host\.memory is missing or not an object/);
  throws(() => parseBudget(doc({ totalKB: '10', budget: { kind: 'slice', limitKB: 7 } })), /host\.memory\.totalKB is missing or not a count/);
  throws(() => parseBudget(doc({ totalKB: 10, budget: { limitKB: 7 } })), /host\.memory\.budget\.kind is missing or not a string/);
});

test('the automatic run waits for an idle station, a Worker with nothing queued and a limit to compute from', async () => {
  const h = setup({ runners: 4 });
  h.nibfin.memory = mem('slice', 12 * GIB_KB, 'nibfin.slice');
  const read = async () => {
    const r = await h.kit.ghNibfin(['status', '--json']);
    return { status: parseHostStatus(r.stdout), budget: parseBudget(r.stdout) };
  };
  let { status, budget } = await read();
  equal(automaticNotReached(status, budget, 'o'), undefined);
  equal(automaticNotReached(status, { ...budget, kind: 'none' }, 'o'), 'the memory budget is none (limit 12582912 KiB), so the host has no limit this check can compute the count from');
  h.nibfin.queued = 2;
  ({ status, budget } = await read());
  match(automaticNotReached(status, budget, 'o') ?? '', /has 2 queued and 0 running job\(s\)$/);
  h.nibfin.queued = 0;
  h.nibfin.busy = { scripted: 1 };
  ({ status, budget } = await read());
  match(automaticNotReached(status, budget, 'o') ?? '', /^the station is not idle; nibfin-host desk-/);
});

const UNIT = 'nibfin-host-1-e2e.service';
const SHOWN = 'ActiveState=active\nUnitFileState=generated\nWantedBy=default.target\n';

interface Options {
  show: string;
  cat: string;
  /** What systemd reports as nibfin.slice's MemoryMax, in bytes. */
  memoryMax: string;
  worker: string;
  facts: Record<string, unknown>;
  noPodman: () => void;
  /** The text of `station add --help`. */
  help: string;
  /** Called when `station add --jobs auto` runs. */
  onAuto: () => void;
  /** Makes the command that puts the station back to its provisioning count fail. */
  restoreFails: boolean;
}

const STATION_HELP = 'Flags:\n      --jobs string   1 to 64 or auto\n      --memory string   limit\n      --dedicated   no limit\n      --verification-jobs int   positions\n      --code string   code\n';

/** Runs the scenario on a correct Linux host with four concurrent jobs on `worker`, which `change` may alter. */
async function run(
  change: (h: Harness, o: Options) => void = () => {},
): Promise<Outcome> {
  const o: Options = { show: SHOWN, cat: '', memoryMax: String(12 * GIB_KB * 1024), worker: STAGING_WORKER_URL, facts: {}, noPodman: () => {}, help: STATION_HELP, onAuto: () => {}, restoreFails: false };
  const h = setup({
    runners: 4,
    respond: (argv, options) => {
      const a = argv.join(' ');
      if (a.startsWith('systemctl --user list-unit-files')) return { stdout: `${UNIT} generated\n` };
      if (a === 'systemctl --user show nibfin.slice -p MemoryMax') return { stdout: `MemoryMax=${o.memoryMax}\n` };
      if (a.startsWith('systemctl --user show')) return { stdout: o.show };
      if (a === `systemctl --user cat ${UNIT}`) return { stdout: o.cat };
      if (argv[0] === 'loginctl') return { stdout: 'yes\n' };
      if (argv[0] === 'which') return { stdout: `/usr/bin/${argv[1]}\n` };
      if (a === 'gh nibfin station add --help') return { stdout: o.help };
      if (a.includes('--jobs auto')) o.onAuto();
      if (a === 'gh nibfin station add claude --jobs 4 --yes' && o.restoreFails) return { code: 1, stderr: 'boom' };
      if (argv[3] === 'add' && options.env?.PATH) {
        o.noPodman();
        return { code: 1, stderr: 'podman_missing: install Podman' };
      }
      return undefined;
    },
  });
  const ctx: RunContext = contextOf(h);
  ctx.ghNibfin = (args, options = {}) => h.kit.exec(['gh', 'nibfin', ...args], { env: options.env });
  h.nibfin.memory = mem('slice', 12 * GIB_KB, 'nibfin.slice');
  h.nibfin.verification = { total: 1, busy: 0 };
  h.nibfin.owner = 'owner';
  const now = await readHostState(hostRun(ctx), 'linux');
  const command = (line: string, stdout = '') => ({ args: line.split(' '), code: 0, stdout, stderr: '' });
  o.facts = {
    commands: [command('station add claude --jobs 4 --yes', 'jobs: 4\njobsAuto: false\n'), command('init --yes'), command('init -R o/peer --yes')],
    hostBefore: { ...now, units: [], linger: 'no' },
    runnerAddDir: '/home/me',
  };
  change(h, o);
  // Rewrites the settings with the Worker; a test that installs other slots does so afterwards.
  h.nibfin.worker = o.worker;
  h.nibfin.install(h.nibfin.slots());
  const facts = ctx.facts;
  ctx.facts = (id) => (id === 'nibfin' ? { ...facts(id), ...o.facts } : undefined);
  return withFastClock(() => runnerAddSetup.run(ctx));
}

/** The `station add` the nibfin step recorded. */
const addRecord = (o: { facts: Record<string, unknown> }) => (o.facts.commands as ExecResult[])[0] as ExecResult;

test('runner-add-setup passes on an installed, connected nibfin-host without any open port', async () => {
  const out = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, /^station add in \/home\/me installed nibfin-host desk-1a2b3c4d, which is connected to the account's Worker https:\/\/nibfin-worker-staging\.tabacotaco\.workers\.dev with 4 fixed concurrent jobs and no published or listening port; --jobs auto gave 5 concurrent jobs \(limit 12582912 KiB, 1 verification\); nibfin\.slice limits memory to 12582912 KiB; /);
  // A final slash makes no difference to the Worker's URL.
  equal((await run((_h, o) => (o.worker = `${STAGING_WORKER_URL}/`))).status, 'passed');
  // systemd may not report who wants the unit; its own text does.
  equal((await run((_h, o) => Object.assign(o, { show: SHOWN.replace('default.target', ''), cat: '[Install]\nWantedBy=default.target\n' }))).status, 'passed');
});

test('each difference fails its own rule and names what was read', async () => {
  type Change = Parameters<typeof run>[0];
  const cases: [string, Change, RegExp][] = [
    ['another Worker', (_h, o) => (o.worker = 'https://nibfin-1.else.workers.dev'), /^R5\.29: nibfin-host uses the Worker https:\/\/nibfin-1\.else\.workers\.dev, but the owner profile's Worker is https:\/\/nibfin-worker-staging\.tabacotaco\.workers\.dev$/],
    ['unit before station add', (_h, o) => ((o.facts.hostBefore as { units: unknown }).units = [{ name: UNIT, state: 'generated' }]), /^R5\.29: the host already had nibfin-host-1-e2e\.service \(generated\) before station add/],
    ['no directory', (_h, o) => delete o.facts.runnerAddDir, /^R5\.29: station add exited 0 in a directory that was not recorded/],
    ['jobs line', (_h, o) => (addRecord(o).stdout = 'jobs: 2\njobsAuto: false\n'), /^R5\.26: station add claude --jobs 4 printed jobs: 2, jobsAuto: false, expected jobs: 4 and jobsAuto: false$/],
    ['no jobs line', (_h, o) => (addRecord(o).stdout = 'slots: 4\n'), /^R5\.26: station add claude --jobs 4 printed no jobs: line \(/],
    ['jobs in status', (h) => h.nibfin.install({ scripted: 3 }), /^R5\.26: status reports 3 concurrent jobs after station add claude --jobs 4, expected 4 fixed; nibfin-host desk-/],
    ['automatic in status', (h) => (h.nibfin.jobsAuto = true), /^R5\.26: status reports 4 concurrent jobs \(automatic\) after station add claude --jobs 4, expected 4 fixed; /],
    ['jobs without Podman', (h, o) => (o.noPodman = () => h.nibfin.install({ claude: 1, scripted: 4 })), /^R5\.27: station add without Podman changed the station from \{"jobs":4,"auto":false,"providers":\["scripted"\]\} to \{"jobs":5,"auto":false,"providers":\["claude","scripted"\]\}; /],
    ['limit differs', (h) => (h.nibfin.memory = mem('slice', 10 * GIB_KB, 'nibfin.slice')), /^R5\.28: the limit status reports is 10485760 KiB, expected the host's 16777216 KiB less max\(4 GiB, 25%\) = 12582912 KiB \(Proposal R6\.2\); R5\.28: systemctl --user show nibfin\.slice has MemoryMax=12884901888, expected the limit status reports, 10485760 KiB/],
    ['slice differs', (_h, o) => (o.memoryMax = String(11 * GIB_KB * 1024)), /^R5\.28: systemctl --user show nibfin\.slice has MemoryMax=11811160064, expected the limit status reports, 12582912 KiB/],
    ['other slice', (h) => (h.nibfin.memory = mem('slice', 12 * GIB_KB, 'x.slice')), /^R5\.28: the budget names the slice x\.slice, expected nibfin\.slice/],
    ['automatic count differs', (h) => (h.nibfin.autoCount = 3), /^R5\.79: the automatic station has 3 concurrent jobs; expected 5 = floor\(12582912 KiB \/ 2 GiB\) - 1 verification, from 1 to 64$/],
    ['no verification count', (h) => (h.nibfin.verification = undefined), /^R5\.79: neither status \(host\.nibfinHost\.verification\.total\) nor station add \(verificationSlots:\) names the verification positions/],
    ['help lacks flags', (_h, o) => (o.help = 'Flags:\n      --jobs string   n\n'), /^R5\.103: station add --help lacks --memory, --dedicated, --verification-jobs, --code \(exit 0; /],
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

test('--jobs 0, --jobs 65 and --memory with --dedicated are refused and leave the station as it was', async () => {
  const seen: string[] = [];
  const out = await run((h) => {
    const answer = h.nibfin.ghNibfin.bind(h.nibfin);
    h.nibfin.ghNibfin = (args) => {
      seen.push(args.join(' '));
      return answer(args);
    };
  });
  equal(out.status, 'passed', out.reason);
  for (const line of ['station add claude --jobs 0 --yes', 'station add claude --jobs 65 --yes', 'station add claude --memory 4G --dedicated --yes'])
    ok(seen.includes(line), line);
  // A refusal that is none: gh-nibfin accepts --jobs 65.
  const lax = await run((h) => {
    const answer = h.nibfin.ghNibfin.bind(h.nibfin);
    h.nibfin.ghNibfin = (args) => (args.includes('65') ? { code: 0, stdout: 'jobs: 65\n', stderr: '' } : answer(args));
  });
  equal(lax.status, 'failed');
  match(lax.reason, /^R5\.26: station add claude --jobs 65 --yes must be refused as invalid_argument naming --jobs \(1 to 64 or auto\); it exited 0: /);
  // --memory with --dedicated accepted, and the station changed by it.
  const both = await run((h) => {
    const answer = h.nibfin.ghNibfin.bind(h.nibfin);
    h.nibfin.ghNibfin = (args) => (args.includes('--dedicated') ? ((h.nibfin.jobsAuto = true), { code: 0, stdout: '', stderr: '' }) : answer(args));
  });
  equal(both.status, 'failed');
  match(both.reason, /^R5\.103: station add claude --memory 4G --dedicated --yes exited 0; .*R5\.26: a refused station add changed the station from /);
});

test('without a slice the Linux limit and the automatic count are not reached, and no automatic station add runs', async () => {
  const h = { calls: [] as string[] };
  const out = await run((n, o) => {
    n.nibfin.memory = mem('none', 16 * GIB_KB);
    o.onAuto = () => h.calls.push('auto');
  });
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: the Linux resource limit \(R5\.28\): status reports the memory budget as none \(limit 16777216 KiB\), not a nibfin\.slice, so the user slice's limit cannot be judged; the automatic job count \(R5\.79\): the memory budget is none /);
  deepEqual(h.calls, []);
});

/** `run` that counts the automatic runs and the status reads after the first blocked one; `onRead` sees each such read. */
async function waiting(change: (h: Harness) => void, onRead: (h: Harness, reads: number) => void = () => {}) {
  const seen = { autos: 0, reads: 0, h: undefined as Harness | undefined };
  const out = await run((h, o) => {
    seen.h = h;
    change(h);
    o.onAuto = () => seen.autos++;
    const answer = h.nibfin.ghNibfin.bind(h.nibfin);
    h.nibfin.ghNibfin = (args) => {
      // The wait logs its first blocked read, so every status read from then on is a re-read, until the automatic run.
      if (args.join(' ') === 'status --json' && !seen.autos && h.logs.some((l) => l.includes('waits up to 900 s'))) onRead(h, ++seen.reads);
      return answer(args);
    };
  });
  return { out, ...seen, h: seen.h as Harness };
}

const JOBS = [
  { repo: 'o/exec', issue: 7, stage: 'deliver', state: 'running', host: 'desk-1a2b3c4d' },
  { repo: 'o/private', issue: 2, stage: 'shape', state: 'queued', waiting: 'no_free_slot' },
];

test('work that ends during the wait is followed by one automatic run', async () => {
  const r = await waiting(
    (h) => {
      h.nibfin.queued = 1;
      h.nibfin.running = 1;
      h.nibfin.workerJobs = () => (h.nibfin.queued + h.nibfin.running ? JOBS : []);
    },
    (h, reads) => {
      if (reads === 3) h.nibfin.queued = h.nibfin.running = 0;
    },
  );
  equal(r.out.status, 'passed', r.out.reason);
  equal(r.autos, 1);
  equal(r.reads, 3);
  const logged = r.h.logs.filter((l) => l.includes('waits up to 900 s'));
  equal(logged.length, 1, 'only the first blocked read is logged');
  match(logged[0] as string, /running deliver job of o\/exec#7, on desk-1a2b3c4d; queued shape job of <owner>\/another-repository#2, waiting "no_free_slot"/);
});

test('work that never ends gets no automatic run, and the reason names what remains and the time waited', async () => {
  const onWorker = await waiting((h) => {
    h.nibfin.queued = 1;
    h.nibfin.running = 1;
    h.nibfin.workerJobs = () => JOBS;
  });
  equal(onWorker.out.status, 'failed');
  equal(onWorker.autos, 0);
  equal(onWorker.reads, 90);
  match(
    onWorker.out.reason,
    /^precondition not reached: the automatic job count \(R5\.79\): still not idle after 90\d s: the Worker .* has 1 queued and 1 running job\(s\); the Worker of owner counts 1 queued and 1 running job\(s\); listed: running deliver job of o\/exec#7, on desk-1a2b3c4d; queued shape job of <owner>\/another-repository#2, waiting "no_free_slot"; nibfin-host desk-1a2b3c4d: service active, .*; station add --jobs auto was not run$/,
  );
  ok(!onWorker.out.reason.includes('o/private'), onWorker.out.reason);
  ok(!onWorker.h.logs.join('\n').includes('o/private'));

  const onStation = await waiting((h) => {
    h.nibfin.jobs = [{ id: 'j1', repo: 'o/private', issue: 4, stage: 'deliver', state: 'running', startedAt: '2026-11-30T03:00:00Z' }];
  });
  equal(onStation.autos, 0);
  match(
    onStation.out.reason,
    /still not idle after 90\d s: the station is not idle; nibfin-host .*jobs deliver of <owner>\/another-repository#4 \(job j1,.*; the Worker of owner counts 0 queued and 0 running job\(s\); status gives no job list \(no jobs field\); station add --jobs auto was not run/,
  );
});

const OFFLINE = [
  { repo: 'o/private', issue: 2, stage: 'shape', state: 'running', host: 'gone-1a2b', online: false, waiting: 'HOST_OFFLINE' },
  { repo: 'o/private', issue: 2, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' },
];
const HELD_JOB = { id: 'j9', repo: 'o/exec', issue: 9, stage: 'deliver', state: 'held', code: 'push_failed', provider: 'scripted', startedAt: '2026-11-30T03:00:00Z' };
const HELD_ENTRY = { repo: 'o/exec', issue: 9, stage: 'deliver', state: 'running', host: 'desk-1a2b3c4d', online: true };

test('work held only for another, offline host is left out, logged, and followed by the automatic run', async () => {
  const r = await waiting((h) => {
    h.nibfin.queued = 1;
    h.nibfin.running = 1;
    h.nibfin.workerJobs = () => OFFLINE;
  });
  equal(r.out.status, 'passed', r.out.reason);
  equal(r.autos, 1);
  equal(r.reads, 0);
  const logged = r.h.logs.filter((l) => l.startsWith('not counted'));
  deepEqual(logged, [
    'not counted for the automatic job count: running shape job of <owner>/another-repository#2, on gone-1a2b, waiting "HOST_OFFLINE" ' +
      '(its host is offline, so it cannot run on this station); queued route job of <owner>/another-repository#2, waiting "EARLIER_JOB" ' +
      '(its host is offline, so it cannot run on this station)',
  ]);
  ok(!r.h.logs.join('\n').includes('o/private'));
});

test('a held job of a deleted sandbox Issue, and the work behind it, does not block the automatic run', async () => {
  const r = await waiting((h) => {
    h.repo('o/exec').deletedIssues = [9];
    h.nibfin.jobs = [HELD_JOB];
    h.nibfin.queued = 2;
    h.nibfin.running = 2;
    h.nibfin.workerJobs = () => [HELD_ENTRY, { repo: 'o/exec', issue: 9, stage: 'route', state: 'queued', waiting: 'EARLIER_JOB' }, ...OFFLINE];
  });
  equal(r.autos, 1, r.out.reason);
  equal(r.reads, 0);
  const logged = r.h.logs.filter((l) => l.startsWith('not counted'));
  equal(logged.length, 2);
  match(logged[0] as string, /^not counted, because GitHub answers 410 \(deleted\) .*deliver of o\/exec#9 \(job j9,/);
  match(logged[1] as string, /running deliver job of o\/exec#9, on desk-1a2b3c4d \(GitHub answers 410 \(deleted\) for its Issue\); queued route job of o\/exec#9, /);
  match(logged[1] as string, /another-repository#2, on gone-1a2b, .*its host is offline/);
});

test('a held job whose Issue is not confirmed as deleted keeps the wait and says why', async () => {
  const r = await waiting((h) => {
    h.nibfin.jobs = [HELD_JOB];
    h.nibfin.running = 1;
    h.nibfin.workerJobs = () => [HELD_ENTRY];
  });
  equal(r.autos, 0);
  ok(r.reads > 1, `${r.reads} re-reads`);
  match(r.out.reason, /still not idle after 90\d s: the station is not idle; nibfin-host .*\(1 busy\).*; deliver of o\/exec#9 \(job j9, .*\), its Issue is not confirmed as deleted: GitHub GET \/repos\/o\/exec\/issues\/9 returned 404, which does not confirm a deletion/);
});

test('offline-held work beside active work is waited for', async () => {
  const r = await waiting((h) => {
    h.nibfin.queued = 1;
    h.nibfin.running = 2;
    h.nibfin.workerJobs = () => [...OFFLINE, { repo: 'o/peer', issue: 1, stage: 'deliver', state: 'running', host: 'other', online: true }];
  });
  equal(r.autos, 0);
  equal(r.reads, 90);
  match(r.out.reason, /still not idle after 90\d s: .*has 1 queued and 2 running job\(s\); .*running deliver job of o\/peer#1, on other; .*station add --jobs auto was not run$/);
  ok(!r.out.reason.includes('o/private'), r.out.reason);
  ok(!r.h.logs.some((l) => l.startsWith('not counted')));
});

test('a reason waiting cannot change is reported without waiting', async () => {
  const r = await waiting((h) => {
    h.nibfin.memory = mem('none', 16 * GIB_KB);
    h.nibfin.queued = 1;
  });
  match(r.out.reason, /the automatic job count \(R5\.79\): the memory budget is none \(limit 16777216 KiB\), .*; station add --jobs auto was not run/);
  equal(r.reads, 0);
  equal(r.autos, 0);
});

test('an abort during the wait issues no automatic station add and no restore', async () => {
  let h2: Harness | undefined;
  await rejects(
    waiting(
      (h) => {
        h2 = h;
        h.nibfin.queued = 1;
      },
      (h) => h.abort(),
    ),
    /harness budget of 190 min ran out/,
  );
  const lines = (h2 as Harness).calls.map((c) => c.argv.join(' '));
  ok(!lines.includes('gh nibfin station add claude --jobs auto --yes'));
  ok(!lines.includes('gh nibfin station add claude --jobs 4 --yes'));
  ok(!lines.includes('systemctl --user restart nibfin-host-1-e2e.service'));
});

test('the station is put back to its provisioning count on scripted after the automatic run', async () => {
  const states: string[] = [];
  const out = await run((h) => {
    const answer = h.nibfin.ghNibfin.bind(h.nibfin);
    h.nibfin.ghNibfin = (args) => {
      const r = answer(args);
      if (args[0] === 'station' && args[2] === 'claude' && args.includes('--jobs'))
        states.push(`${args[args.indexOf('--jobs') + 1]}→${h.nibfin.settings().slots} ${Object.keys(h.nibfin.settings().providers).join('+')}`);
      return r;
    };
  });
  equal(out.status, 'passed', out.reason);
  // The refusals leave no state; the automatic run adds claude beside scripted, the restore leaves scripted alone.
  deepEqual(states.slice(-2), ['auto→5 scripted+claude', '4→4 scripted+claude']);
});

test('a failed restore fails the scenario as run state and keeps the automatic result', async () => {
  const out = await run((h, o) => {
    o.restoreFails = true;
    h.nibfin.autoCount = 3;
  });
  equal(out.status, 'failed');
  match(
    out.reason,
    /^run state: restoring the station after the automatic count failed: station add claude --jobs 4 --yes: exited 1: .*boom.*; reading the station back: .*; the scenario had also failed: R5\.79: the automatic station has 3 concurrent jobs/,
  );
});

test('an abort during the automatic run still issues the count, the provider write and the restart, and reports run state', async () => {
  let h2: Harness | undefined;
  await rejects(
    run((h, o) => {
      h2 = h;
      o.onAuto = () => h.abort();
    }),
    /^Error: run state: restoring the station failed: .*restarting nibfin-host: .*; the scenario had also failed: /,
  );
  const lines = (h2 as Harness).calls.map((c) => c.argv.join(' '));
  const at = (l: string) => lines.lastIndexOf(l);
  ok(at('gh nibfin station add claude --jobs 4 --yes') > at('gh nibfin station add claude --jobs auto --yes'));
  ok(at('systemctl --user restart nibfin-host-1-e2e.service') > at('gh nibfin station add claude --jobs 4 --yes'));
  deepEqual(Object.keys((h2 as Harness).nibfin.settings().providers), ['scripted']);
  equal((h2 as Harness).nibfin.settings().slots, 4);
});
