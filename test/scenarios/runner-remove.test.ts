import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import type { CoreLimit } from '../../src/host/ratelimit.ts';
import { Check, outcomeOf, tail } from '../../scenarios/lib/check.ts';
import type { StartTaskRecord, TaskSeen } from '../../scenarios/lib/github.ts';
import type { HoldJob } from '../../scenarios/lib/hold.ts';
import type { Outcome } from '../../src/types.ts';
import {
  busyLastReport,
  checkRemaining,
  confirmsRevocation,
  hostStopOf,
  judgeBusyLast,
  judgeIdleFirst,
  judgeRevoked,
  judgeSlice,
  noIdleCapacity,
  noStartTaskReason,
  notReachedEntry,
  readOtherStations,
  readSlice,
  readStationList,
  removeStep,
  runnerRemove,
  sliceFile,
  startTasksToCheck,
} from '../../scenarios/management/runner-remove.ts';
import type { DuringRead, HoldRead, RemoveDeps, SettingsRead, StatusRead } from '../../scenarios/management/runner-remove.ts';
import type { HostStatus } from '../../scenarios/lib/host-status.ts';
import { withFastClock } from '../host/fakes.ts';
import { EXEC, contextOf, setup } from './kit.ts';
import { jobId } from './nibfin-host.ts';

const PODMAN = 'C:\\Program Files\\RedHat\\Podman\\podman.exe';
const start = (name: string): TaskSeen => ({
  name,
  actions: [{ execute: `"${PODMAN}"`, arguments: 'machine start' }],
  triggers: ['MSFT_TaskLogonTrigger'],
});
const other = (name: string, execute: string, args: string): TaskSeen => ({
  name,
  actions: [{ execute, arguments: args }],
  triggers: [],
});
const recorded = (task?: TaskSeen, tasks: TaskSeen[] = task ? [task] : []): StartTaskRecord =>
  task ? { tasks, task } : { tasks };

test('startTasksToCheck: the recorded task still present is checked, first, alongside another new start task', () => {
  const record = recorded(start('\\nibfin-podman'));
  deepEqual(startTasksToCheck({ record, present: ['\\nibfin-podman'], fresh: [start('\\nibfin-podman')] }), {
    tasks: ['\\nibfin-podman'],
  });
  deepEqual(
    startTasksToCheck({
      record,
      present: ['\\x', '\\nibfin-podman'],
      fresh: [start('\\x'), start('\\nibfin-podman')],
    }),
    { tasks: ['\\nibfin-podman', '\\x'] },
  );
});

test('startTasksToCheck: with no record, or only a read error, a new start task is found', () => {
  deepEqual(startTasksToCheck({ present: ['\\p'], fresh: [start('\\p')] }), { tasks: ['\\p'] });
  deepEqual(startTasksToCheck({ record: { tasks: [], error: 'boom' }, present: ['\\p'], fresh: [start('\\p')] }), {
    tasks: ['\\p'],
  });
});

test('startTasksToCheck: a new task that runs podman machine start through conhost --headless is checked', () => {
  const fresh = [
    other('\\Nibfin podman machine', 'conhost.exe', `--headless ${PODMAN} machine start podman-machine-default`),
  ];
  deepEqual(startTasksToCheck({ present: ['\\Nibfin podman machine'], fresh }), { tasks: ['\\Nibfin podman machine'] });
  const stop = [other('\\stop', 'conhost.exe', `--headless "${PODMAN}" machine stop`)];
  deepEqual(startTasksToCheck({ present: ['\\stop'], fresh: stop }), { missing: 'none' });
});

test('startTasksToCheck: a new non-podman task is not taken as the start task', () => {
  const fresh = [
    other('\\a', 'C:\\x.exe', 'machine start'),
    other('\\b', PODMAN, 'machine stop'),
    { name: '\\c', error: 'access denied' },
  ];
  deepEqual(startTasksToCheck({ present: ['\\a', '\\b', '\\c'], fresh }), { missing: 'none' });
  deepEqual(startTasksToCheck({ record: recorded(), present: ['\\a'], fresh }), { missing: 'unrecorded' });
});

test('noStartTaskReason: the recorded task gone at the start is named, with what an earlier removal may have done', () => {
  const record = recorded(start('\\nibfin-podman'));
  const found = startTasksToCheck({ record, present: [], fresh: [] });
  deepEqual(found, { missing: 'gone' });
  const reason = noStartTaskReason({ record, missing: 'gone', fresh: [], older: [] });
  match(reason, /^station add's scheduled task that runs podman machine start cannot be checked for removal: /);
  match(reason, /the recorded task \\nibfin-podman \(actions: ".*podman\.exe" machine start\) was gone/);
  match(reason, /an earlier station removal may have removed it — file a new request/);
  match(reason, /new since before station add at runner-remove start: none$/);
});

test('noStartTaskReason: with no start task anywhere, it lists the new tasks and their actions, or the read error', () => {
  const fresh = [other('\\a', 'C:\\x.exe', 'machine start'), { name: '\\c', error: 'access denied' }];
  const unrecorded = noStartTaskReason({
    record: recorded(undefined, [other('\\u', 'cmd.exe', '/c echo')]),
    missing: 'unrecorded',
    fresh,
    older: [],
  });
  match(unrecorded, /the record right after station add found no such task \(new tasks then: \\u \(actions: cmd\.exe \/c echo\)\)/);
  match(
    unrecorded,
    /new since before station add at runner-remove start: \\a \(actions: C:\\x\.exe machine start\), \\c \(read error: access denied\)$/,
  );
  const failed = noStartTaskReason({ record: { tasks: [], error: 'powershell exited 1' }, missing: 'none', fresh: [], older: [] });
  match(failed, /could not read the scheduled tasks: powershell exited 1/);
  match(noStartTaskReason({ missing: 'none', fresh: [], older: [] }), /left no record of the tasks right after station add/);
});

test('noStartTaskReason: a start task that existed before station add is named as not new', () => {
  const reason = noStartTaskReason({
    record: recorded(),
    missing: 'unrecorded',
    fresh: [],
    older: [start('\\podman-start'), other('\\podman-update', PODMAN, 'machine stop')],
  });
  match(reason, /a start task \\podman-start \(actions: .*machine start\) is present but existed before station add/);
  doesNotMatch(reason, /\\podman-update/);
});

const RESET = Date.UTC(2026, 10, 28, 18, 0, 0);
const res = (code: number, stdout = '', stderr = ''): ExecResult => ({ code, stdout, stderr });
const LIMITED = res(1, '', 'GitHub GET /repos/o/exec/actions/runners failed after 3 retries: API rate limit exceeded for user');

/** Deps whose `ghNibfin` answers `results` in turn and whose limit reads answer `limits` in turn. */
function deps(results: ExecResult[], limits: (CoreLimit | Error)[] = [], waitedMs = 0) {
  const calls: string[] = [];
  const d: RemoveDeps = {
    ghNibfin: async (args, opts) => (
      calls.push(`gh nibfin ${args.join(' ')}${opts?.limitWaited ? ' (limit waited)' : ''}`),
      results.shift() ?? res(0)
    ),
    readLimit: async () => {
      calls.push('read limit');
      const l = limits.shift() ?? new Error('no limit');
      if (l instanceof Error) throw l;
      return l;
    },
    waitForLimit: async () => (calls.push('wait for limit'), { waitedMs }),
    sleep: async (ms) => void calls.push(`sleep ${ms}`),
    log: (l) => void calls.push(`log ${l}`),
  };
  return { d, calls };
}
const empty = { limit: 5000, remaining: 0, resetAt: RESET };
const room = { limit: 5000, remaining: 4200, resetAt: RESET };
const COUNT = ['station', 'remove', 'claude', '--yes'];
const ALL = ['station', 'remove', 'claude', '--delete-login', '--yes'];
const ALL_LEFT = ['read-back 0 (R5.32)', 'registrations (R5.31)', 'volume (R6.23)', 'start task (R5.16)'];

test('removeStep: a rate-limited remove is not rerun and names the limit read', async () => {
  const { d, calls } = deps([LIMITED], [empty]);
  const r = await removeStep(d, COUNT, false);
  ok('rateLimited' in r);
  deepEqual(calls, ['gh nibfin station remove claude --yes', 'read limit']);
  const c = new Check();
  const entry = notReachedEntry('station remove claude --yes', r, ['read-back 0 (R5.32)', 'idle first (R5.32)']);
  const o = outcomeOf(c, [entry], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^precondition not reached: station remove claude --yes failed under a GitHub rate limit, exiting 1: /);
  match(o.reason, /API rate limit exceeded for user/);
  match(o.reason, /limit read after it: 0 of 5000 core REST calls left, resetting at 2026-11-28T18:00:00\.000Z/);
  match(o.reason, /not reached: read-back 0 \(R5\.32\), idle first \(R5\.32\)$/);
  doesNotMatch(o.reason, /\bR5\.3[12]:/);
});

test('removeStep: no rate-limit text but no core calls left still counts as rate-limited', async () => {
  const r = await removeStep(deps([res(1, '', 'boom')], [empty]).d, COUNT, false);
  ok('rateLimited' in r);
});

test('removeStep: a rate-limited remove-all is rerun once after the wait and its pass lets the checks go on', async () => {
  const { d, calls } = deps([LIMITED, res(0, 'remaining: 0\n')], [empty], 300_000);
  const r = await removeStep(d, ALL, true);
  ok('ok' in r);
  equal(r.ok.stdout, 'remaining: 0\n');
  equal(r.retried?.result, LIMITED);
  deepEqual(calls, [
    'gh nibfin station remove claude --delete-login --yes',
    'read limit',
    'log gh nibfin station remove claude --delete-login --yes failed under a GitHub rate limit; waiting for the limit, then running it once more',
    'wait for limit',
    'gh nibfin station remove claude --delete-login --yes',
  ]);
});

test('removeStep: with core room left (a secondary limit) the rerun waits one minute first', async () => {
  const { d, calls } = deps([LIMITED, res(0)], [room], 0);
  ok('ok' in (await removeStep(d, ALL, true)));
  ok(calls.includes('sleep 60000'));
  ok(calls.indexOf('sleep 60000') < calls.lastIndexOf('gh nibfin station remove claude --delete-login --yes'));
});

test('removeStep: a rerun that is still rate-limited gives one not-reached entry and no rule problem', async () => {
  const { d } = deps([LIMITED, LIMITED], [empty, new Error('GitHub GET /rate_limit returned 500: Server Error')], 1000);
  const r = await removeStep(d, ALL, true);
  ok('rateLimited' in r);
  const o = outcomeOf(new Check(), [notReachedEntry('station remove claude --delete-login --yes', r, ALL_LEFT)], 'unused');
  match(o.reason, /^precondition not reached: station remove claude --delete-login --yes failed under a GitHub rate limit \(on its rerun after a rate-limited try\)/);
  match(o.reason, /the limit could not be read \(GitHub GET \/rate_limit returned 500: Server Error\)/);
  doesNotMatch(o.reason, /\bR(5\.31|5\.32|6\.23|5\.16):/);
  match(o.reason, /read-back 0 \(R5\.32\), registrations \(R5\.31\), volume \(R6\.23\), start task \(R5\.16\)$/);
});

test('removeStep: a failed remove with room left is not rerun: one R5.31 problem plus one not-reached entry', async () => {
  const { d, calls } = deps([res(1, '', 'podman: no such container')], [room]);
  const r = await removeStep(d, ALL, true);
  ok('failed' in r);
  equal(calls.filter((x) => x.startsWith('gh nibfin')).length, 1);
  const c = new Check();
  c.fail('R5.31', `station remove claude --delete-login --yes exited 1: ${tail(r.failed.result)}`);
  const o = outcomeOf(c, [notReachedEntry('station remove claude --delete-login --yes', r, ALL_LEFT)], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^R5\.31: station remove claude --delete-login --yes exited 1: podman: no such container; precondition not reached: /);
  match(o.reason, /failed while the limit had room, exiting 1 \(the R5\.31 failure\); limit read after it: 4200 of 5000/);
  equal(o.reason.match(/\bR5\.31:/g)?.length, 1);
  doesNotMatch(o.reason, /\bR(5\.32|6\.23|5\.16):/);
});

test('outcomeOf: with both removes passing the outcome is as Check gives it', async () => {
  const r = await removeStep(deps([res(0, 'remaining: 1\n')]).d, COUNT, false);
  deepEqual(r, { ok: res(0, 'remaining: 1\n') });
  deepEqual(outcomeOf(new Check(), [], 'all good'), { status: 'passed', reason: 'all good' });
  const c = new Check();
  c.fail('R6.23', 'the login volume still exists');
  deepEqual(outcomeOf(c, [], 'all good'), {
    status: 'failed',
    reason: 'R6.23: the login volume still exists',
    failedRules: ['R6.23'],
  });
});

test('removeStep: limitWaited goes to the first try only; a rerun after a rate-limited try waits and runs normally', async () => {
  const one = deps([res(0, 'remaining: 1\n')]);
  ok('ok' in (await removeStep(one.d, COUNT, false, { limitWaited: true })));
  deepEqual(one.calls, ['gh nibfin station remove claude --yes (limit waited)']);

  const two = deps([LIMITED, res(0)], [empty], 1000);
  ok('ok' in (await removeStep(two.d, ALL, true, { limitWaited: true })));
  deepEqual(
    two.calls.filter((x) => x.startsWith('gh nibfin') || x === 'wait for limit'),
    [
      'gh nibfin station remove claude --delete-login --yes (limit waited)',
      'wait for limit',
      'gh nibfin station remove claude --delete-login --yes',
    ],
  );

  const plain = deps([res(0)]);
  await removeStep(plain.d, COUNT, false);
  deepEqual(plain.calls, ['gh nibfin station remove claude --yes']);
});

const HOLD = { repo: 'o/exec', issue: 77, jobId: '0b5f7a52-3c1e-4d2a-9e41-000000000003', host: 'desk-1a2b3c4d' };
const job = (status: HoldJob['status'], completedAt: string | null = null): HoldJob => ({
  status,
  conclusion: completedAt ? 'success' : null,
  startedAt: '2026-11-28T08:35:20Z',
  completedAt,
});

test('the remaining jobs are added up over all providers', () => {
  const problems = (out: string, want: number) => {
    const c = new Check();
    checkRemaining(c, out, want, 'CMD');
    return c.problems;
  };
  deepEqual(problems('remaining: map[claude:0 scripted:1]\n', 1), []);
  deepEqual(problems('remaining: map[]\n', 0), []);
  deepEqual(problems('remaining: map[claude:0 scripted:1]\n', 0), ['R5.32: CMD reads back remaining: claude 0, scripted 1, expected 0 in all']);
  deepEqual(problems('remaining: 1\n', 1), ['R5.32: CMD: the remaining-count read-back is the malformed line "remaining: 1"']);
});

test('judgeBusyLast: only a Job that ran when the last removal started and then succeeded is a pass', () => {
  const running = job('in_progress');
  const done = job('completed', '2026-11-28T08:40:00Z');
  const killed: HoldJob = { ...done, conclusion: 'exit code 137' };
  const judge = (before: Parameters<typeof judgeBusyLast>[0]['before'], after: Parameters<typeof judgeBusyLast>[0]['after']) =>
    judgeBusyLast({ hold: HOLD, before, after, command: 'CMD' });
  const problem = (r: ReturnType<typeof judge>) => ('problem' in r ? r.problem : '');
  const entry = (r: ReturnType<typeof judge>) => ('entry' in r ? r.entry : '');
  deepEqual(judge([running], done), { finished: true });
  match(problem(judge([running], running)), /^CMD returned without waiting for the busy Job: the hold job .* is still in_progress/);
  match(problem(judge([running], killed)), /^CMD stopped the busy Job instead of waiting for it: the hold job .* ended with exit code 137, expected success$/);
  // Killed by a rate-limited first try: the rerun does not hide it.
  match(problem(judge([running, killed], killed)), /ended with exit code 137/);
  for (const before of [done, killed])
    match(entry(judge([before], before)), /was not running right before CMD: completed with (success|exit code 137) \(started_at .*; so this check was not reached: /);
  match(entry(judge([{ error: 'podman broke' }], done)), /right before CMD: could not be read \(podman broke\)/);
  match(entry(judge([running], { error: 'podman broke' })), /could not be read right after CMD \(podman broke\)/);
  match(entry(judge([running, done], done)), /ended before the rerun of CMD that removed the provider: completed with success/);
});

/** One status read of nibfin-host with `total` concurrent jobs of which `busy` run. */
const statusOf = (o: { total: number; busy: number; service?: string; installed?: boolean | null }): StatusRead => ({
  status: {
    path: 'gh',
    host: 'present',
    workers: [],
    nibfinHost: {
      installed: o.installed === undefined ? true : o.installed,
      service: o.service ?? 'active',
      shared: { total: o.total, busy: o.busy },
      slots: [{ provider: 'scripted', total: o.total, busy: o.busy }],
      jobs: [{ id: HOLD.jobId, repo: HOLD.repo, issue: HOLD.issue, stage: 'shape', state: 'running', startedAt: 'T', provider: 'scripted' }],
    },
  } as HostStatus,
});
const settingsOf = (providers: Record<string, number>): SettingsRead => ({
  settings: { providers: Object.fromEntries(Object.entries(providers).map(([k, slots]) => [k, { slots }])) },
});
const BEFORE = settingsOf({ claude: 4 });
const during = (total: number, busy: number, j: HoldRead = job('in_progress'), service = 'active'): DuringRead => ({ status: statusOf({ total, busy, service }), job: j });

test('noIdleCapacity: an active nibfin-host with no job count above its busy jobs while the hold runs', () => {
  equal(noIdleCapacity(during(1, 1)), true);
  equal(noIdleCapacity(during(0, 0)), true);
  equal(noIdleCapacity(during(4, 1)), false);
  equal(noIdleCapacity(during(1, 1, job('completed', '2026-11-28T08:40:00Z'))), false);
  equal(noIdleCapacity(during(1, 1, { error: 'podman broke' })), false);
  equal(noIdleCapacity(during(0, 0, job('in_progress'), 'inactive')), false);
  equal(noIdleCapacity({ status: { error: 'boom' }, job: job('in_progress') }), false);
  equal(noIdleCapacity({ status: statusOf({ total: 0, busy: 0, installed: null }), job: job('in_progress') }), false);
});

test('judgeIdleFirst: no idle capacity while the hold runs passes; idle capacity throughout fails; the rest is not reached', () => {
  const judge = (before: HoldRead | undefined, reads: DuringRead[]) => judgeIdleFirst({ hold: HOLD, before, reads, command: 'CMD' });
  const running = job('in_progress');
  deepEqual(judge(running, [during(4, 1), during(0, 0)]), { idleFirst: true });
  const failed = judge(running, [during(4, 1), during(4, 1), during(4, 1), during(4, 1)]) as { problem: string };
  match(failed.problem, /^while CMD ran and the hold job .* was still running, status never showed the idle concurrent jobs gone \(4 read\(s\) showed idle capacity: .*4 concurrent job\(s\), 1 busy while the hold job was in_progress/);
  // A read that failed is kept as a fact; the others still decide.
  deepEqual(judge(running, [{ status: { error: 'restarting' }, job: running }, during(1, 1)]), { idleFirst: true });
  const unread = judge(running, [{ status: { error: 'restarting' }, job: running }]) as { entry: string };
  match(unread.entry, /^no status read succeeded while CMD ran \(1 tried; the first: a status read failed \(restarting\) while the hold job was in_progress \(started_at .*\)\); so this check was not reached: the idle concurrent jobs go first/);
  match((judge(running, []) as { entry: string }).entry, /^no status read succeeded while CMD ran \(0 tried\)/);
  // The hold must have been running before the command, and was seen running in some read.
  for (const before of [job('completed', '2026-11-28T08:40:00Z'), { error: 'podman broke' }, undefined])
    match((judge(before, [during(1, 1)]) as { entry: string }).entry, /was not running right before CMD: /);
  match((judge(running, [during(4, 1, job('completed', '2026-11-28T08:40:00Z'))]) as { entry: string }).entry, /was not seen running in any status read taken while CMD ran: /);
});

test('hostStopOf reads the last died event of the container, none, or the error', async () => {
  const ok = (stdout: string) => async () => ({ code: 0, stdout, stderr: '' });
  const died = (code: number) => JSON.stringify({ ID: 'h1', Status: 'died', Time: '2026-11-28T05:18:31Z', ContainerExitCode: code });
  const start = JSON.stringify({ ID: 'h1', Status: 'start', Time: '2026-11-28T05:00:00Z' });
  const seen: string[][] = [];
  const exec = async (argv: string[]) => (seen.push(argv), { code: 0, stdout: `${start}\n${died(2)}\n`, stderr: '' });
  const r = await hostStopOf(exec, 'nibfin-host-1-e2e', '2026-11-28T05:00:00.000Z');
  match((r as { at: string }).at, /^\d{4}-\d\d-\d\dT/);
  equal((r as { exitCode: number }).exitCode, 2);
  deepEqual(seen[0]?.slice(-4), ['--filter', 'type=container', '--filter', 'container=nibfin-host-1-e2e']);
  deepEqual(await hostStopOf(ok(`${start}\n`), 'c', 'S'), { none: true });
  match((await hostStopOf(async () => ({ code: 125, stdout: '', stderr: 'no filter' }), 'c', 'S') as { error: string }).error, /exited 125: no filter/);
  const throws = async (): Promise<never> => Promise.reject(new Error('gone'));
  match(((await hostStopOf(throws, 'c', 'S')) as { error: string }).error, /gone/);
});

test('busyLastReport: always an R5.32 failure with the command output, the reads before it, the Job end and the container stop', () => {
  const base = {
    problem: 'CMD stopped the busy Job instead of waiting for it: the hold job J ended with exit code 137, expected success',
    output: 'try: removing | stderr line',
    statusBefore: statusOf({ total: 4, busy: 1 }),
    settingsBefore: BEFORE,
    jobEnd: { ...job('completed', '2026-11-28T05:18:30Z'), conclusion: 'exit code 137' },
    container: 'nibfin-host-1-e2e',
    sinceIso: 'S',
  };
  const facts = (t: string) =>
    match(t, /command output: try: removing \| stderr line; before the command: nibfin-host .*concurrent jobs 4 \(1 busy\).*; settings\.json jobs claude 4; the hold job's end: completed with exit code 137 \(started_at .*completed_at 2026-11-28T05:18:30Z\); /);
  const died = busyLastReport({ ...base, stop: { at: '2026-11-28T05:18:31.000Z', exitCode: 0 } });
  equal(died.rule, 'R5.32');
  match(died.text, /^CMD stopped the busy Job.*; command output: /);
  doesNotMatch(died.text, /run state|mismatch/);
  facts(died.text);
  match(died.text, /nibfin-host-1-e2e died at 2026-11-28T05:18:31\.000Z with exit code 0$/);
  const none = busyLastReport({ ...base, stop: { none: true } });
  match(none.text, /has no died event since S$/);
  const unread = busyLastReport({ ...base, statusBefore: { error: 'boom' }, stop: { error: 'podman broke' } });
  match(unread.text, /before the command: the status before the command could not be read \(boom\)/);
  match(unread.text, /when nibfin-host's container nibfin-host-1-e2e stopped could not be read \(podman broke\)$/);
});

test('readStationList reads the hosts of the station list JSON, or the error', async () => {
  const run = (r: Partial<ExecResult>) => async () => ({ code: 0, stdout: '', stderr: '', ...r });
  const body = { worker: 'https://w', hosts: [{ userId: 1, name: 'desk', login: 'o', code: 'abc', online: true, createdAt: 'T' }], items: [], notes: [] };
  deepEqual(await readStationList(run({ stdout: JSON.stringify(body) })), { hosts: [{ userId: 1, name: 'desk' }] });
  deepEqual(await readStationList(run({ stdout: JSON.stringify({ ...body, hosts: null }) })), { hosts: [] });
  match(((await readStationList(run({ code: 1, stderr: 'no token' }))) as { error: string }).error, /station list --json exited 1: no token/);
  match(((await readStationList(run({ stdout: 'not json' }))) as { error: string }).error, /JSON/);
  match(((await readStationList(run({ stdout: '{}' }))) as { error: string }).error, /no hosts list/);
  match(((await readStationList(run({ stdout: JSON.stringify({ hosts: [{ name: 'x' }] }) }))) as { error: string }).error, /without userId and name/);
});

test('judgeRevoked: the station must have been listed before and not after; an unread or unlisted one is not reached', () => {
  const list = (...names: [number, string][]) => ({ hosts: names.map(([userId, name]) => ({ userId, name })) });
  const judge = (o: Partial<Parameters<typeof judgeRevoked>[0]> = {}) =>
    judgeRevoked({ id: 1, name: 'desk', before: list([1, 'desk'], [2, 'other']), after: list([2, 'other']), ...o });
  deepEqual(judge(), { revoked: true });
  deepEqual(judge({ after: list([1, 'desk'], [2, 'other']) }), {
    problem: 'station list still has the station 1:desk after the removal, expected its host key revoked and the host gone',
  });
  // The same name under another user is another station.
  deepEqual(judge({ after: list([2, 'desk']) }), { revoked: true });
  match((judge({ before: list([2, 'other']) }) as { entry: string }).entry, /^before the removal station list did not list the station 1:desk \(it listed 2:other\); so this check was not reached: station list no longer has the station 1:desk \(R5\.32, R6\.33\)$/);
  match((judge({ before: { error: 'exited 1' } }) as { entry: string }).entry, /^before the removal, exited 1; /);
  match((judge({ after: { error: 'exited 1' } }) as { entry: string }).entry, /^after the removal, exited 1; /);
});

test('the revocation line must name this host exactly', () => {
  equal(confirmsRevocation('plan\r\n  [confirmed] revoke host key desk: revoked\r\n', 'desk'), true);
  equal(confirmsRevocation('[confirmed] revoke host key desk-2: revoked', 'desk'), false);
  equal(confirmsRevocation('[failed] revoke host key desk: refused', 'desk'), false);
});

test('judgeSlice: the slice must be gone when no other station was on the host; the rest is not exercised', () => {
  const judge = (o: Partial<Parameters<typeof judgeSlice>[0]> = {}) =>
    judgeSlice({ before: { present: true }, others: { units: [] }, after: { present: false }, ...o });
  deepEqual(judge(), { removed: true });
  match((judge({ after: { present: true } }) as { problem: string }).problem, /^the last provider's removal left nibfin\.slice \(its file exists or the slice is active\), with no other station on the host$/);
  match((judge({ others: { units: ['nibfin-host-2.container'] }, after: { present: true } }) as { entry: string }).entry, /^R5\.16's removal of nibfin\.slice was not exercised: another station is on the host \(nibfin-host-2\.container\)/);
  match((judge({ before: { present: false } }) as { entry: string }).entry, /was not exercised: the station had no nibfin\.slice before the removal$/);
  match((judge({ before: { error: 'boom' } }) as { entry: string }).entry, /could not be read before the removal \(boom\)/);
  match((judge({ others: { error: 'boom' } }) as { entry: string }).entry, /other stations on the host could not be listed \(boom\)/);
  match((judge({ after: { error: 'boom' } }) as { entry: string }).entry, /could not be read after the removal \(boom\)/);
});

test('readSlice and readOtherStations read the files gh-nibfin writes through the host commands', async () => {
  const env = { XDG_CONFIG_HOME: '/h/.config', XDG_RUNTIME_DIR: '/run/user/9' };
  equal(sliceFile(env), '/h/.config/systemd/user/nibfin.slice');
  const calls: { argv: string[]; env?: Record<string, string> }[] = [];
  const host = (file: number, active: number, ls?: ExecResult) => ({
    env,
    exec: async (argv: string[], options?: { env?: Record<string, string> }) => {
      calls.push({ argv, env: options?.env });
      if (argv[0] === 'test') return { code: file, stdout: '', stderr: '' };
      if (argv[0] === 'systemctl') return { code: active, stdout: active === 0 ? 'active\n' : 'inactive\n', stderr: '' };
      return ls ?? { code: 0, stdout: '', stderr: '' };
    },
  });
  deepEqual(await readSlice(host(0, 3)), { present: true });
  deepEqual(await readSlice(host(1, 0)), { present: true });
  deepEqual(await readSlice(host(1, 3)), { present: false });
  deepEqual(calls.slice(0, 2).map((c) => c.argv), [['test', '-e', '/h/.config/systemd/user/nibfin.slice'], ['systemctl', '--user', 'is-active', 'nibfin.slice']]);
  deepEqual(calls[1]?.env, { XDG_RUNTIME_DIR: '/run/user/9' });
  match(((await readSlice(host(2, 3))) as { error: string }).error, /test -e .* exited 2/);
  const own = 'nibfin-host-1-e2e.container';
  const listing = (stdout: string) => host(1, 3, { code: 0, stdout, stderr: '' });
  deepEqual(await readOtherStations(listing(`${own}\nREADME\nnibfin-host-2.container\nnibfin-host-1.container\n`), 1), {
    units: ['nibfin-host-2.container', 'nibfin-host-1.container'],
  });
  deepEqual(await readOtherStations(listing(`${own}\n`), 1), { units: [] });
  deepEqual(await readOtherStations(host(1, 3, { code: 2, stdout: '', stderr: 'ls: cannot access: No such file or directory' }), 1), { units: [] });
  match(((await readOtherStations(host(1, 3, { code: 1, stdout: '', stderr: 'denied' }), 1)) as { error: string }).error, /exited 1: denied/);
});

type Harness = ReturnType<typeof setup>;

/** What the host shows of `nibfin.slice` and the other stations, and how the removal changes it. */
interface Linux {
  file: boolean;
  active: boolean;
  others: string[];
  /** Whether the removal of the last provider takes the slice away. */
  removes: boolean;
}

interface Options {
  /** How the station answers while `station remove` runs: it applies the removal at once, or keeps its idle capacity. */
  restart?: 'applies' | 'idle' | 'unreadable';
  linux?: Partial<Linux>;
  /** Changes the harness once the command is under way. */
  change?: (h: Harness) => void;
  /** Alters the result of the scenario's own `station remove`. */
  result?: (r: ExecResult, h: Harness) => void;
  /** Answers the n-th try (from 1) of the scenario's own `station remove` without running it. */
  refuse?: (n: number) => ExecResult | undefined;
  /** Changes the harness before the scenario starts. */
  prepare?: (h: Harness) => void;
  /** Runs when the command is about to start, after the hold is running. */
  start?: (h: Harness) => void;
  /** Alters the answer to a command other than the scenario's removal. */
  other?: (args: string[]) => ExecResult | undefined;
  facts?: Record<string, unknown>;
}

/**
 * Runs the scenario on four `scripted` jobs; nibfin-host starts the hold's Job as soon as its Issue
 * exists. While the removal runs, the fake restarts without providers (`applies`), or keeps showing
 * all four jobs (`idle`), for a few reads, and then does what the command does.
 */
async function run(o: Options = {}) {
  const linux: Linux = { file: true, active: true, others: [], removes: true, ...o.linux };
  const h = setup({
    runners: 4,
    respond: (argv) => {
      if (argv[1] === 'volume') return { stdout: 'other\n' };
      if (argv[0] === 'test') return { code: linux.file ? 0 : 1 };
      if (argv.join(' ') === 'systemctl --user is-active nibfin.slice') return { code: linux.active ? 0 : 3, stdout: linux.active ? 'active\n' : 'inactive\n' };
      if (argv[0] === 'ls') return { stdout: ['nibfin-host-1-e2e.container', ...linux.others].join('\n') + '\n' };
      return undefined;
    },
  });
  h.nibfin.others = [{ name: 'other', online: false }];
  o.prepare?.(h);
  const ctx = contextOf(h, { hostBefore: { platform: 'linux', units: [] }, ...o.facts });
  const removes: { args: string; loaded: Record<string, number>; slots: Record<string, number>; running: boolean }[] = [];
  const removeOptions: unknown[] = [];
  const settingsFile = h.nibfin.file;
  let unreadable = false;
  ctx.ghNibfin = async (args, options = {}) => {
    const issue = h.repo(EXEC).issues.at(-1)?.number;
    if (issue !== undefined && !h.nibfin.containers.length) {
      const startedAt = Date.now();
      h.nibfin.containers.push({ id: 'shape1', repo: EXEC, issue, job: jobId(2), stage: 'shape', provider: 'scripted', startedAt });
      h.nibfin.logs.set(jobId(2), 'Round 1: Shape Author\n');
      h.nibfin.jobs = [{ id: jobId(2), repo: EXEC, issue, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(startedAt).toISOString() }];
    }
    // While the hold runs, nibfin-host answers no status: it is restarting.
    if (o.restart === 'unreadable' && unreadable && args[0] === 'status' && h.nibfin.containers[0]?.endedAt === undefined)
      return { code: 1, stdout: '', stderr: 'restarting' };
    if (args[0] === 'station' && args[1] === 'list') unreadable = true;
    const other = o.other?.(args);
    if (other) return other;
    const own = args[0] === 'station' && args[1] === 'remove' && args.includes('--delete-login');
    if (!own) return h.kit.exec(['gh', 'nibfin', ...args], { env: options.env });
    removeOptions.push(options);
    const refused = o.refuse?.(removeOptions.length);
    if (refused) return (removes.push({ args: args.join(' '), loaded: h.nibfin.loaded, slots: h.nibfin.slots(), running: true }), refused);
    removes.push({ args: args.join(' '), loaded: h.nibfin.loaded, slots: h.nibfin.slots(), running: h.nibfin.containers[0]?.endedAt === undefined });
    o.start?.(h);
    const saved = readFileSync(settingsFile, 'utf8');
    if (o.restart !== 'idle' && o.restart !== 'unreadable')
      writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(saved), providers: {} }));
    // The station answers a few status reads in this state, as it does while the command waits for the job.
    for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 6000));
    o.change?.(h);
    writeFileSync(settingsFile, saved);
    const r = await h.kit.exec(['gh', 'nibfin', ...args], { env: options.env });
    if (r.code === 0 && linux.removes) Object.assign(linux, { file: false, active: false });
    o.result?.(r, h);
    return r;
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('the scenario must not call the Worker directly'));
  let out: Outcome;
  try {
    out = await withFastClock(() => runnerRemove.run(ctx));
  } finally {
    globalThis.fetch = realFetch;
  }
  return { h, out, removes, removeOptions, linux };
}

const passing = /^station remove claude took the idle concurrent jobs off at once while the hold Job ran, waited for it, read back 0, stopped nibfin-host, revoked its host key \(desk-1a2b3c4d is no longer in station list\) and deleted the login volume, removed nibfin\.slice; the Owner's station is restored on scripted$/;

test('runner-remove: station remove claude takes the idle jobs first, waits for the hold, revokes the key and the Owner is restored', async () => {
  const { h, out, removes, removeOptions } = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, passing);
  doesNotMatch(out.reason, /note:/);
  deepEqual(removeOptions, [{ limitWaited: true }]);
  deepEqual(removes, [{ args: 'station remove claude --delete-login --yes', loaded: { scripted: 4 }, slots: { claude: 4 }, running: true }]);
  equal(h.repo(EXEC).issues[0]?.state, 'closed');
  // Restored: the station is back with its four jobs, on scripted.
  deepEqual(h.nibfin.slots(), { scripted: 4 });
  equal(h.nibfin.service, 'active');
});

test('a rate-limited first try of the removal is rerun once and the run says so', async () => {
  const { out, removes } = await run({
    refuse: (n) => (n === 1 ? { code: 1, stdout: '', stderr: 'API rate limit exceeded for user' } : undefined),
  });
  equal(removes.length, 2);
  equal(out.status, 'passed', out.reason);
  match(out.reason, /; gh nibfin station remove claude --delete-login --yes passed on its rerun after one rate-limited try; the Owner's station is restored/);
});

test('a station that keeps its idle capacity while the hold runs fails R5.32 naming the reads', async () => {
  const { out } = await run({ restart: 'idle' });
  equal(out.status, 'failed');
  match(out.reason, /^R5\.32: while station remove claude --delete-login --yes ran and the hold job .* was still running, status never showed the idle concurrent jobs gone \(\d+ read\(s\) showed idle capacity: .*4 concurrent job\(s\), 0 busy while the hold job was in_progress/);
  doesNotMatch(out.reason, /precondition not reached/);
});

test('status reads that all fail during the command are not reached, never a pass', async () => {
  const { out } = await run({ restart: 'unreadable' });
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: no status read succeeded while station remove claude --delete-login --yes ran \(\d+ tried; the first: a status read failed \(.*restarting/);
  doesNotMatch(out.reason, /\bR5\.32: /);
});

test('a hold that ended before the command is not reached and never a pass', async () => {
  const end = (args: string[], h: Harness) => (args[1] === 'list' && Object.assign(h.nibfin.containers[0] as object, { endedAt: Date.now(), exitCode: 0 }), undefined);
  let hh: Harness | undefined;
  const { out } = await run({ prepare: (h) => void (hh = h), other: (args) => end(args, hh as Harness) });
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: the hold job .* was not running right before station remove claude --delete-login --yes: completed with success .*the idle concurrent jobs go first.*; the hold job .* was not running right before station remove claude --delete-login --yes: completed with success .*the busy Job finishes before its provider is removed/);
  doesNotMatch(out.reason, /\bR5\.32: /);
});

test('a removal that stops the busy Job or does not wait for it is an R5.32 failure with the facts', async () => {
  const stopped = await run({ restart: 'applies', change: (h) => (h.nibfin.lastRemoval = 'stop') });
  match(stopped.out.reason, /^R5\.32: station remove claude --delete-login --yes stopped the busy Job instead of waiting for it: the hold job .* ended with exit code 137, expected success; command output: .*before the command: nibfin-host .*; settings\.json jobs claude 4; the hold job's end: completed with exit code 137 .*; nibfin-host's container nibfin-host-1-e2e (died|has no died event)/);
  doesNotMatch(stopped.out.reason, /run state|mismatch/);
  const ignored = await run({ change: (h) => (h.nibfin.lastRemoval = 'ignore') });
  match(ignored.out.reason, /^R5\.32: station remove claude --delete-login --yes returned without waiting for the busy Job: the hold job .* is still in_progress/);
});

test('a key that is not revoked fails R6.33 on station list, with the output line still read', async () => {
  const { out } = await run({ change: (h) => (h.nibfin.revokes = false) });
  match(out.reason, /^R6\.33: station list still has the station 1:desk-1a2b3c4d after the removal, expected its host key revoked and the host gone/);
  doesNotMatch(out.reason, /precondition/);
  const silent = await run({ result: (r) => void (r.stdout = r.stdout.replace(/.*revoke host key.*\n/, '')) });
  match(silent.out.reason, /^R6\.33: gh nibfin station remove claude --delete-login --yes printed no line "\[confirmed\] revoke host key desk-1a2b3c4d"/);
});

test('a station not listed before the removal makes the revocation check not reached', async () => {
  const { out } = await run({
    other: (args) => (args[0] === 'station' && args[1] === 'list' ? { code: 0, stdout: JSON.stringify({ worker: 'w', hosts: [] }), stderr: '' } : undefined),
  });
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: before the removal station list did not list the station 1:desk-1a2b3c4d \(it listed none\); so this check was not reached/);
});

test('a nibfin-host that still runs after the last removal fails naming its service and container', async () => {
  const { out } = await run({ result: (_r, h) => void (h.nibfin.service = 'active') });
  match(out.reason, /^R5\.32: after the last provider was removed, nibfin-host-1-e2e\.service is active, expected it stopped; .*; R5\.32: after the last provider was removed, the container nibfin-host-1-e2e still exists/);
});

test('a hold that never shows its Shape Author is not reached, and no removal runs', async () => {
  const { h, out, removes } = await run({ prepare: (h) => void (h.nibfin.logs.set = () => h.nibfin.logs) });
  match(out.reason, /^precondition not reached: no busy hold Job, so no station remove was run: timed out after 300 s waiting for the host log /);
  deepEqual(removes, []);
  equal(h.repo(EXEC).issues[0]?.state, 'closed');
});

test('R5.16 on Linux: the slice left behind, another station and no slice before', async () => {
  const left = await run({ linux: { removes: false } });
  match(left.out.reason, /^R5\.16: the last provider's removal left nibfin\.slice \(its file exists or the slice is active\), with no other station on the host$/);
  const another = await run({ linux: { others: ['nibfin-host-2.container'], removes: false } });
  equal(another.out.status, 'failed');
  match(another.out.reason, /^precondition not reached: R5\.16's removal of nibfin\.slice was not exercised: another station is on the host \(nibfin-host-2\.container\)/);
  doesNotMatch(another.out.reason, /\bR5\.16: /);
  const none = await run({ linux: { file: false, active: false } });
  match(none.out.reason, /^precondition not reached: R5\.16's removal of nibfin\.slice was not exercised: the station had no nibfin\.slice before the removal$/);
});

test('a removal that fails with room left is R5.31 plus one not-reached entry, and the station is left whole', async () => {
  const { out, h } = await run({ refuse: () => ({ code: 1, stdout: '', stderr: 'podman: boom' }) });
  equal(out.status, 'failed');
  match(out.reason, /^R5\.31: gh nibfin station remove claude --delete-login --yes exited 1: .*; precondition not reached: gh nibfin station remove claude --delete-login --yes failed while the limit had room, exiting 1 \(the R5\.31 failure\); .*so these checks were not reached: the idle concurrent jobs removed first \(R5\.32\), .*nibfin\.slice removed \(R5\.16\)$/);
  // Nothing was removed, so the restore finds no gap; the station stays on claude until the teardown removes it.
  deepEqual(h.nibfin.slots(), { claude: 4 });
});

test('a restore that fails is run state with its cause, and the rule verdicts stay', async () => {
  const { out } = await run({
    other: (args) => (args[0] === 'station' && args[1] === 'add' ? { code: 1, stdout: '', stderr: 'no login' } : undefined),
  });
  equal(out.status, 'failed');
  match(out.reason, /^run state: restoring the Owner's 4 Runner slots .*gh nibfin station add claude --jobs 4 --yes exited 1: .*no login/s);
  doesNotMatch(out.reason, /\bR5\.\d+: |\bR6\.\d+: /);
});
