import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import type { CoreLimit } from '../../src/host/ratelimit.ts';
import { Check, outcomeOf, tail } from '../../scenarios/lib/check.ts';
import type { StartTaskRecord, TaskSeen } from '../../scenarios/lib/github.ts';
import type { HoldJob } from '../../scenarios/lib/hold.ts';
import type { Outcome } from '../../src/types.ts';
import { readHostStatus } from '../../scenarios/lib/host-status.ts';
import {
  busyLastCause,
  busyLastPrecheck,
  busyLastReport,
  busyLastNotExercised,
  checkRemaining,
  confirmsRevocation,
  holdAcrossRemove,
  hostStopOf,
  judgeBusyLast,
  judgeDrain,
  judgeRevoked,
  noStartTaskReason,
  notReachedEntry,
  removeStep,
  runnerRemove,
  startTasksToCheck,
} from '../../scenarios/management/runner-remove.ts';
import type { HostStatus } from '../../scenarios/lib/host-status.ts';
import type { RemoveDeps, SettingsRead, StatusRead } from '../../scenarios/management/runner-remove.ts';
import { checkWorkerOfGist } from '../../scenarios/management/runner-add-setup.ts';
import { withFastClock } from '../host/fakes.ts';
import { CLOUDFLARE_ENV_BLANK } from '../../scenarios/lib/worker-gist.ts';
import { EXEC, contextOf, recordGist, setup } from './kit.ts';
import { WORKER, jobId } from './nibfin-host.ts';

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
  match(reason, /^runner add's scheduled task that runs podman machine start cannot be checked for removal: /);
  match(reason, /the recorded task \\nibfin-podman \(actions: ".*podman\.exe" machine start\) was gone/);
  match(reason, /an earlier Runner removal may have removed it — file a new request/);
  match(reason, /new since before runner add at runner-remove start: none$/);
});

test('noStartTaskReason: with no start task anywhere, it lists the new tasks and their actions, or the read error', () => {
  const fresh = [other('\\a', 'C:\\x.exe', 'machine start'), { name: '\\c', error: 'access denied' }];
  const unrecorded = noStartTaskReason({
    record: recorded(undefined, [other('\\u', 'cmd.exe', '/c echo')]),
    missing: 'unrecorded',
    fresh,
    older: [],
  });
  match(unrecorded, /the record right after runner add found no such task \(new tasks then: \\u \(actions: cmd\.exe \/c echo\)\)/);
  match(
    unrecorded,
    /new since before runner add at runner-remove start: \\a \(actions: C:\\x\.exe machine start\), \\c \(read error: access denied\)$/,
  );
  const failed = noStartTaskReason({ record: { tasks: [], error: 'powershell exited 1' }, missing: 'none', fresh: [], older: [] });
  match(failed, /could not read the scheduled tasks: powershell exited 1/);
  match(noStartTaskReason({ missing: 'none', fresh: [], older: [] }), /left no record of the tasks right after runner add/);
});

test('noStartTaskReason: a start task that existed before runner add is named as not new', () => {
  const reason = noStartTaskReason({
    record: recorded(),
    missing: 'unrecorded',
    fresh: [],
    older: [start('\\podman-start'), other('\\podman-update', PODMAN, 'machine stop')],
  });
  match(reason, /a start task \\podman-start \(actions: .*machine start\) is present but existed before runner add/);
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
const COUNT = ['runner', 'remove', 'claude', '--count', '2', '--yes'];
const ALL = ['runner', 'remove', 'claude', '--delete-login', '--yes'];
const ALL_LEFT = ['read-back 0 (R5.32)', 'registrations (R5.31)', 'volume (R6.23)', 'start task (R5.16)'];

test('removeStep: a rate-limited --count remove is not rerun and names the limit read', async () => {
  const { d, calls } = deps([LIMITED], [empty]);
  const r = await removeStep(d, COUNT, false);
  ok('rateLimited' in r);
  deepEqual(calls, ['gh nibfin runner remove claude --count 2 --yes', 'read limit']);
  const c = new Check();
  const entry = notReachedEntry('runner remove claude --count 2 --yes', r, ['read-back 1 (R5.32)', 'idle first (R5.32)']);
  const o = outcomeOf(c, [entry], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^precondition not reached: runner remove claude --count 2 --yes failed under a GitHub rate limit, exiting 1: /);
  match(o.reason, /API rate limit exceeded for user/);
  match(o.reason, /limit read after it: 0 of 5000 core REST calls left, resetting at 2026-11-28T18:00:00\.000Z/);
  match(o.reason, /not reached: read-back 1 \(R5\.32\), idle first \(R5\.32\)$/);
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
    'gh nibfin runner remove claude --delete-login --yes',
    'read limit',
    'log gh nibfin runner remove claude --delete-login --yes failed under a GitHub rate limit; waiting for the limit, then running it once more',
    'wait for limit',
    'gh nibfin runner remove claude --delete-login --yes',
  ]);
});

test('removeStep: with core room left (a secondary limit) the rerun waits one minute first', async () => {
  const { d, calls } = deps([LIMITED, res(0)], [room], 0);
  ok('ok' in (await removeStep(d, ALL, true)));
  ok(calls.includes('sleep 60000'));
  ok(calls.indexOf('sleep 60000') < calls.lastIndexOf('gh nibfin runner remove claude --delete-login --yes'));
});

test('removeStep: a rerun that is still rate-limited gives one not-reached entry and no rule problem', async () => {
  const { d } = deps([LIMITED, LIMITED], [empty, new Error('GitHub GET /rate_limit returned 500: Server Error')], 1000);
  const r = await removeStep(d, ALL, true);
  ok('rateLimited' in r);
  const o = outcomeOf(new Check(), [notReachedEntry('runner remove claude --delete-login --yes', r, ALL_LEFT)], 'unused');
  match(o.reason, /^precondition not reached: runner remove claude --delete-login --yes failed under a GitHub rate limit \(on its rerun after a rate-limited try\)/);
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
  c.fail('R5.31', `runner remove claude --delete-login --yes exited 1: ${tail(r.failed.result)}`);
  const o = outcomeOf(c, [notReachedEntry('runner remove claude --delete-login --yes', r, ALL_LEFT)], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^R5\.31: runner remove claude --delete-login --yes exited 1: podman: no such container; precondition not reached: /);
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
  deepEqual(outcomeOf(c, [], 'all good'), { status: 'failed', reason: 'R6.23: the login volume still exists' });
});

test('removeStep: limitWaited goes to the first try only; a rerun after a rate-limited try waits and runs normally', async () => {
  const one = deps([res(0, 'remaining: 1\n')]);
  ok('ok' in (await removeStep(one.d, COUNT, false, { limitWaited: true })));
  deepEqual(one.calls, ['gh nibfin runner remove claude --count 2 --yes (limit waited)']);

  const two = deps([LIMITED, res(0)], [empty], 1000);
  ok('ok' in (await removeStep(two.d, ALL, true, { limitWaited: true })));
  deepEqual(
    two.calls.filter((x) => x.startsWith('gh nibfin') || x === 'wait for limit'),
    [
      'gh nibfin runner remove claude --delete-login --yes (limit waited)',
      'wait for limit',
      'gh nibfin runner remove claude --delete-login --yes',
    ],
  );

  const plain = deps([res(0)]);
  await removeStep(plain.d, COUNT, false);
  deepEqual(plain.calls, ['gh nibfin runner remove claude --count 2 --yes']);
});

const HOLD = { repo: 'o/exec', issue: 77, jobId: '0b5f7a52-3c1e-4d2a-9e41-000000000003', host: 'desk-1a2b3c4d' };
const job = (status: HoldJob['status'], completedAt: string | null = null): HoldJob => ({
  status,
  conclusion: completedAt ? 'success' : null,
  startedAt: '2026-11-28T08:35:20Z',
  completedAt,
});
const CMD = 'runner remove claude --count 3 --yes';
const IDLE = 'only the busy Runner registered, idle ones first (R5.32)';
const CONCL = "the busy Job's success conclusion after the remove-all (R5.32)";
const across = (o: Partial<Parameters<typeof holdAcrossRemove>[0]>) =>
  holdAcrossRemove({
    hold: HOLD,
    before: job('in_progress'),
    after: job('in_progress'),
    removeStartedAt: '2026-11-28T08:35:30.000Z',
    removeEndedAt: '2026-11-28T08:36:10.000Z',
    limit: { read: room, waitedMs: 0 },
    command: CMD,
    left: [IDLE, CONCL],
    ...o,
  });

test('holdAcrossRemove: a hold in_progress before and after the remove lets idle-first be judged as R5.32', () => {
  deepEqual(across({}), { across: true });
  // Judged: a wrong Runner left is still an R5.32 problem.
  const c = new Check();
  c.fail('R5.32', 'after removing 3 of 4 Runners, o/exec lists [x-claude-4]; expected only the busy x-claude-3');
  const o = outcomeOf(c, [], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^R5\.32: after removing 3 of 4 Runners/);
});

test('holdAcrossRemove: a hold that ended during the remove names the job, Issue, host, job times, remove times and the wait', () => {
  const r = across({
    after: job('completed', '2026-11-28T08:37:21Z'),
    limit: { read: { limit: 5000, remaining: 274, resetAt: RESET }, waitedMs: 1_662_000 },
  });
  ok('entry' in r);
  const e = r.entry;
  match(e, /^the hold job 0b5f7a52-3c1e-4d2a-9e41-000000000003 of o\/exec#77 on desk-1a2b3c4d was not seen busy for the whole runner remove claude --count 3 --yes: /);
  match(e, /right before it the job was in_progress \(started_at 2026-11-28T08:35:20Z, completed_at none\)/);
  match(e, /right after it completed with success \(started_at 2026-11-28T08:35:20Z, completed_at 2026-11-28T08:37:21Z\)/);
  match(e, /the remove ran from 2026-11-28T08:35:30\.000Z to 2026-11-28T08:36:10\.000Z/);
  match(e, /before the hold it waited 1662 s for the core REST limit \(read: 274 of 5000 core REST calls left, resetting at 2026-11-28T18:00:00\.000Z\)/);
  match(e, /the remove itself did not wait for the limit/);
  match(e, /not reached: only the busy Runner registered, idle ones first \(R5\.32\), the busy Job's success conclusion after the remove-all \(R5\.32\)$/);
  const o = outcomeOf(new Check(), [e], 'unused');
  equal(o.status, 'failed');
  match(o.reason, /^precondition not reached: the hold job 0b5f7a52-/);
  doesNotMatch(o.reason, /\bR5\.32:/);
});

test('holdAcrossRemove: a hold already completed before the remove, or an unreadable job, gives one not-reached entry', () => {
  const done = across({ before: job('completed', '2026-11-28T08:37:21Z'), after: job('completed', '2026-11-28T08:37:21Z') });
  ok('entry' in done);
  match(done.entry, /right before it the job was completed with success \(started_at 2026-11-28T08:35:20Z, completed_at 2026-11-28T08:37:21Z\)/);
  match(done.entry, /before the hold it did not wait for the core REST limit \(read: 4200 of 5000/);

  const unread = across({
    after: { error: 'podman ps --quiet exited 125: cannot connect to Podman' },
    limit: { readError: 'GitHub GET /rate_limit returned 500', waitedMs: 0 },
    left: [CONCL],
  });
  ok('entry' in unread);
  match(unread.entry, /right after it could not be read \(podman ps --quiet exited 125: cannot connect to Podman\)/);
  match(unread.entry, /before the hold the core REST limit could not be read \(GitHub GET \/rate_limit returned 500\), so it did not wait/);
  match(unread.entry, /not reached: the busy Job's success conclusion after the remove-all \(R5\.32\)$/);

  // Appended after other rule problems, without a rule id of its own.
  const c = new Check();
  c.fail('R6.23', 'the login volume nibfin-home-claude still exists after --delete-login');
  const o = outcomeOf(c, [done.entry], 'unused');
  match(o.reason, /^R6\.23: the login volume .*; precondition not reached: the hold job 0b5f7a52-/);
  doesNotMatch(o.reason, /\bR5\.32:/);
});

test('the remaining slots are added up over all providers', () => {
  const problems = (out: string, want: number) => {
    const c = new Check();
    checkRemaining(c, out, want, 'CMD');
    return c.problems;
  };
  deepEqual(problems('remaining: map[claude:0 scripted:1]\n', 1), []);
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
  match(entry(judge([running, done], done)), /ended before the rerun of CMD that removed the slot: completed with success/);
});

const statusOf = (o: { slots: [string, number, number][]; jobProvider?: string | null; listed?: boolean; installed?: boolean | null }): StatusRead => ({
  status: {
    path: 'gh',
    host: 'present',
    workers: [],
    nibfinHost: {
      installed: o.installed === undefined ? true : o.installed,
      slots: o.slots.map(([provider, total, busy]) => ({ provider, total, busy })),
      jobs:
        o.listed === false
          ? []
          : [{ id: HOLD.jobId, repo: HOLD.repo, issue: HOLD.issue, stage: 'shape', state: 'running', startedAt: 'T', ...(o.jobProvider === null ? {} : { provider: o.jobProvider ?? 'scripted' }) }],
    },
  } as HostStatus,
});
const settingsOf = (providers: Record<string, number>): SettingsRead => ({
  settings: { providers: Object.fromEntries(Object.entries(providers).map(([k, slots]) => [k, { slots }])) },
});
const REWRITTEN = settingsOf({ scripted: 0, claude: 1 });

test('busyLastCause: a busy job under another provider than the claude of settings.json is a mismatch; the rest is claude or unread', () => {
  const cause = (status: StatusRead, settings: SettingsRead = REWRITTEN) => busyLastCause({ hold: HOLD, status, settings });
  const kind = (c: ReturnType<typeof cause>) => Object.keys(c)[0];
  const text = (c: ReturnType<typeof cause>) => Object.values(c)[0] as string;
  // By the job's provider.
  const byJob = cause(statusOf({ slots: [['claude', 1, 0], ['scripted', 0, 1]] }));
  equal(kind(byJob), 'mismatch');
  match(text(byJob), /busy job 0b5f7a52-3c1e-4d2a-9e41-000000000003 under scripted \(running\).*claude 1 \(0 busy\), scripted 0 \(1 busy\).*settings\.json slots scripted 0, claude 1/);
  // By the busy counts, when the job lists no provider.
  equal(kind(cause(statusOf({ slots: [['claude', 1, 0], ['scripted', 0, 1]], jobProvider: null }))), 'mismatch');
  equal(kind(cause(statusOf({ slots: [['claude', 1, 0], ['scripted', 0, 1]], listed: false }))), 'mismatch');
  // Reported as a busy claude slot, by the job or by the count.
  equal(kind(cause(statusOf({ slots: [['claude', 1, 1]], jobProvider: 'claude' }))), 'claude');
  equal(kind(cause(statusOf({ slots: [['claude', 1, 1]], jobProvider: null }))), 'claude');
  // No mismatch: settings.json keeps the slots on the other provider too, or has no claude slot.
  const same = cause(statusOf({ slots: [['claude', 0, 0], ['scripted', 1, 1]] }), settingsOf({ scripted: 1 }));
  equal(kind(same), 'claude');
  match(text(same), /no provider mismatch/);
  equal(kind(cause(statusOf({ slots: [['scripted', 1, 1]] }), settingsOf({ scripted: 1, claude: 1 }))), 'claude');
  // Unread facts.
  const unread = (c: ReturnType<typeof cause>) => (kind(c) === 'unread' ? text(c) : `not unread: ${kind(c)}`);
  match(unread(cause({ error: 'boom' })), /^the cause cannot be told apart: the status before the command could not be read \(boom\)/);
  match(unread(cause(statusOf({ slots: [], installed: null }))), /shows no readable nibfin-host/);
  match(unread(cause(statusOf({ slots: [['claude', 1, 0]], listed: false }))), /is not listed and no slot is reported busy/);
  match(unread(cause(statusOf({ slots: [['claude', 1, 0]], jobProvider: null }))), /lists no provider and no slot is reported busy/);
  match(unread(cause(statusOf({ slots: [['claude', 1, 1]]}), { error: 'EACCES' })), /settings\.json could not be read \(EACCES\)/);
  match(unread(cause(statusOf({ slots: [['claude', 1, 1]] }), { settings: undefined })), /settings\.json does not exist/);
  match(unread(cause(statusOf({ slots: [['claude', 1, 1]] }), { settings: {} })), /settings\.json has no providers object/);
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

test('busyLastReport: a mismatch is run state; a claude job and an unread fact stay R5.32, all with the facts', () => {
  const statusBefore = statusOf({ slots: [['claude', 1, 0], ['scripted', 0, 1]] });
  const base = {
    problem: 'CMD stopped the busy Job instead of waiting for it: the hold job J ended with exit code 137, expected success',
    output: 'try: removing | stderr line',
    statusBefore,
    settingsBefore: REWRITTEN,
    jobEnd: { ...job('completed', '2026-11-28T05:18:30Z'), conclusion: 'exit code 137' },
    container: 'nibfin-host-1-e2e',
    sinceIso: 'S',
  };
  const facts = (t: string) => {
    match(t, /command output: try: removing \| stderr line; before the command: nibfin-host .*claude 1 \(0 busy\), scripted 0 \(1 busy\).*; settings\.json slots scripted 0, claude 1; the hold job's end: completed with exit code 137 \(started_at .*completed_at 2026-11-28T05:18:30Z\); /);
  };
  const mismatch = busyLastReport({ ...base, cause: { mismatch: 'M' }, stop: { at: '2026-11-28T05:18:31.000Z', exitCode: 0 } });
  equal(mismatch.rule, 'run state');
  match(mismatch.text, /^CMD stopped the busy Job.*; this is not an R5\.32 verdict: .*without restarting nibfin-host .*R8\.26.*: M; /);
  facts(mismatch.text);
  match(mismatch.text, /nibfin-host-1-e2e died at 2026-11-28T05:18:31\.000Z with exit code 0$/);
  const claude = busyLastReport({ ...base, cause: { claude: 'reported claude' }, stop: { none: true } });
  equal(claude.rule, 'R5.32');
  match(claude.text, /^CMD stopped the busy Job.*; reported claude; /);
  facts(claude.text);
  match(claude.text, /has no died event since S$/);
  const unread = busyLastReport({ ...base, cause: { unread: 'the cause cannot be told apart: X' }, stop: { error: 'podman broke' } });
  equal(unread.rule, 'R5.32');
  match(unread.text, /; the cause cannot be told apart: X; /);
  match(unread.text, /when nibfin-host's container nibfin-host-1-e2e stopped could not be read \(podman broke\)$/);
});

test('judgeRevoked: the Worker must have exactly this one host fewer; an unread or unlisted host is not reached', () => {
  const judge = (before: number, after: number, o: Partial<Parameters<typeof judgeRevoked>[0]> = {}) =>
    judgeRevoked({ name: 'desk', worker: 'https://w', listed: true, listing: 'L', before: { online: 1, total: before }, after: { online: 0, total: after }, ...o });
  deepEqual(judge(3, 2), { revoked: true });
  for (const after of [3, 1, 4])
    deepEqual(judge(3, after), {
      problem: `the Worker https://w had 3 registered host(s) before the last removal and has ${after} after it, expected 2 without the revoked host desk`,
    });
  match((judge(3, 2, { listed: false }) as { entry: string }).entry, /^before the last removal L; so this check was not reached/);
  match((judge(3, 2, { before: { error: 'GET x returned 500' } }) as { entry: string }).entry, /^before the last removal, GET x returned 500; /);
  match((judge(3, 2, { after: { error: 'GET x returned 500' } }) as { entry: string }).entry, /^after the last removal, GET x returned 500; /);
});

test('the revocation line must name this host exactly', () => {
  equal(confirmsRevocation('plan\r\n  [confirmed] revoke host key desk: revoked\r\n', 'desk'), true);
  equal(confirmsRevocation('[confirmed] revoke host key desk-2: revoked', 'desk'), false);
  equal(confirmsRevocation('[failed] revoke host key desk: refused', 'desk'), false);
});

type Harness = ReturnType<typeof setup>;

/**
 * Runs the scenario on four `scripted` slots; nibfin-host starts the hold's Job as soon as its Issue exists.
 * `afterRemove` may alter the result of the n-th removal.
 */
async function run(
  change: (h: Harness) => void = () => {},
  afterRemove: (h: Harness, n: number, r: ExecResult) => void = () => {},
  facts: Record<string, unknown> = {},
) {
  const h = setup({ runners: 4, respond: (argv) => (argv[1] === 'volume' ? { stdout: 'other\n' } : undefined) });
  recordGist(h);
  h.nibfin.others = [{ name: 'other', online: false }];
  const ctx = contextOf(h, { hostBefore: { platform: 'linux', units: [] }, ...facts });
  const removes: { args: string; loaded: Record<string, number>; slots: Record<string, number>; running: boolean }[] = [];
  const removeOptions: unknown[] = [];
  ctx.ghNibfin = async (args, options = {}) => {
    const issue = h.repo(EXEC).issues.at(-1)?.number;
    if (issue !== undefined && !h.nibfin.containers.length) {
      const startedAt = Date.now();
      h.nibfin.containers.push({ id: 'shape1', repo: EXEC, issue, job: jobId(2), stage: 'shape', provider: 'scripted', startedAt });
      h.nibfin.logs.set(jobId(2), 'Round 1: Shape Author\n');
      h.nibfin.jobs = [{ id: jobId(2), repo: EXEC, issue, stage: 'shape', provider: 'scripted', state: 'running', startedAt: new Date(startedAt).toISOString() }];
    }
    const remove = args[1] === 'remove';
    if (remove) removeOptions.push(options);
    if (remove)
      removes.push({ args: args.join(' '), loaded: h.nibfin.loaded, slots: h.nibfin.slots(), running: h.nibfin.containers[0]?.endedAt === undefined });
    const r = await h.kit.exec(['gh', 'nibfin', ...args], { env: options.env });
    if (remove) afterRemove(h, removes.length, r);
    return r;
  };
  change(h);
  const realFetch = globalThis.fetch;
  globalThis.fetch = h.nibfin.fetch;
  let out: Outcome;
  try {
    out = await withFastClock(() => runnerRemove.run(ctx));
  } finally {
    globalThis.fetch = realFetch;
  }
  return { h, out, removes, removeOptions };
}

/** Ends the hold's Job container with `exitCode` the next time Podman's events are read, which is while the scenario waits for it after the first removal. */
const endsWhileAwaited = (exitCode: number) => (h: Harness, n: number) => {
  if (n === 1) h.nibfin.endJobsOnEvents = exitCode;
};
/** Moves the busy job to claude after the first removal, as a real claude hold would be counted. */
const countedAsClaude = (h: Harness, n: number) => {
  if (n === 1) Object.assign(h.nibfin.jobs[0] as object, { provider: 'claude' });
};

/** Runs each hook in turn after a removal. */
const both = (...hooks: ((h: Harness, n: number, r: ExecResult) => void)[]) => (h: Harness, n: number, r: ExecResult) => hooks.forEach((f) => f(h, n, r));

test('runner-remove lets a hold that nibfin-host counts under scripted finish first, and records the busy wait as not exercised, passing', async () => {
  const { h, out, removes, removeOptions } = await run(() => {}, endsWhileAwaited(0));
  equal(out.status, 'passed', out.reason);
  match(out.reason, /let the busy hold Job finish before the last removal/);
  match(out.reason, /; note: R5\.32's busy wait \(the busy Job finishes before its slot is removed\) was not exercised: the hold job .* was let finish before runner remove claude --delete-login --yes \(completed with success \(started_at .*completed_at .*\)\) because right before the command nibfin-host reported the busy job .* under scripted .*concurrent jobs 1 \(0 busy\) on claude.*settings\.json slots claude 1.*; Proposal R8\.26 .*Proposal R8\.27 .*cannot name that slot or count it as busy$/);
  doesNotMatch(out.reason, /precondition not reached|\bR5\.32:|run state|waited for the busy one/);
  const env = Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, '']));
  deepEqual(removeOptions, [{ limitWaited: true, env }, { limitWaited: true, env }]);
  deepEqual(removes, [
    // The running nibfin-host still has the scripted slots it loaded; only the file was split.
    { args: 'runner remove claude --count 3 --yes', loaded: { scripted: 4 }, slots: { claude: 4, scripted: 4 }, running: true },
    { args: 'runner remove claude --delete-login --yes', loaded: { claude: 1, scripted: 1 }, slots: { claude: 1 }, running: false },
  ]);
  equal(h.repo(EXEC).issues[0]?.state, 'closed');
  equal((await readHostStatus(h.kit.ghNibfin)).source, 'gist', 'status can no longer read the Worker with the host key');
});

test('a hold that ends badly while awaited is run state naming its end, never an R5.32 verdict; the last removal still runs', async () => {
  const { out, removes } = await run(() => {}, endsWhileAwaited(137));
  equal(removes.length, 2);
  match(out.reason, /^run state: the hold job .* did not end with success while the scenario waited for it before the last removal: completed with exit code 137 \(started_at .*completed_at .*\); this is not an R5\.32 verdict; note: R5\.32's busy wait .* was let finish before /);
  doesNotMatch(out.reason, /precondition not reached/);
  doesNotMatch(out.reason, /\bR5\.32: /);
});

test('a hold that never ends while awaited is run state naming the timeout and the job state', async () => {
  const { out, removes } = await run();
  equal(removes.length, 2);
  match(out.reason, /^run state: the hold job .* did not end with success while the scenario waited for it before the last removal: in_progress \(started_at .*completed_at none\); the wait failed: .*timed out.*; this is not an R5\.32 verdict; note: R5\.32's busy wait /);
  doesNotMatch(out.reason, /precondition not reached/);
});

test('on the scripted-counted path another not-reached cause still fails, with the not-exercised note attached', async () => {
  const { out } = await run(
    () => {},
    both(endsWhileAwaited(0), (_h, n, r) => void (n === 2 && (r.code = 1))),
  );
  equal(out.status, 'failed');
  match(out.reason, /precondition not reached: /);
  match(out.reason, /; note: R5\.32's busy wait \(the busy Job finishes before its slot is removed\) was not exercised: /);
  doesNotMatch(out.reason, /busy wait[^;]*not reached/);
});

test('a hold that nibfin-host counts under claude is not let finish: the last removal waits for it and passes', async () => {
  const { out, removes } = await run(() => {}, countedAsClaude);
  equal(out.status, 'passed', out.reason);
  match(out.reason, /^runner remove took the 3 idle slot\(s\) first, waited for the busy one, read back 1 then 0, stopped nibfin-host, revoked its host key at the Worker the owner's gist names and deleted the login volume, with no Cloudflare login$/);
  equal(removes[1]?.running, true);
});

test('a removal that stops the busy Job, does not wait for it or does not revoke the key fails naming it', async () => {
  // Reported as a busy claude slot, the stopped Job is an R5.32 failure with the facts.
  const asClaude = await run((h) => (h.nibfin.lastRemoval = 'stop'), countedAsClaude);
  match(asClaude.out.reason, /^R5\.32: runner remove claude --delete-login --yes stopped the busy Job instead of waiting for it: .*; the busy slot was reported as a busy claude slot; .*command output: /);
  doesNotMatch(asClaude.out.reason, /run state/);

  const ignore = await run((h) => (h.nibfin.lastRemoval = 'ignore'), countedAsClaude);
  match(ignore.out.reason, /^R5\.32: runner remove claude --delete-login --yes returned without waiting for the busy Job: .* is still in_progress/);

  // Status unreadable right before the command: still R5.32, naming the unread fact.
  const unread = await run(
    (h) => (h.nibfin.lastRemoval = 'stop'),
    (h, n) => {
      const answer = h.nibfin.ghNibfin.bind(h.nibfin);
      if (n === 1) h.nibfin.ghNibfin = (args) => (args[0] === 'status' ? { code: 1, stdout: '', stderr: 'boom' } : answer(args));
    },
  );
  match(unread.out.reason, /R5\.32: runner remove claude --delete-login --yes stopped the busy Job instead of waiting for it: .*; the cause cannot be told apart: the status before the command could not be read \(/);

  const key = await run((h) => (h.nibfin.revokes = false), endsWhileAwaited(0));
  match(
    key.out.reason,
    new RegExp(`^R6\\.33: the Worker ${WORKER.replace(/\./g, '\\.')} had 2 registered host\\(s\\) before the last removal and has 2 after it, expected 1 without the revoked host desk-1a2b3c4d; note: R5\\.32's busy wait `),
  );
});

test('busyLastPrecheck: only a running Job counted under another provider is let finish', () => {
  const running = job('in_progress');
  const done = job('completed', '2026-11-28T08:40:00Z');
  const pre = (j: Parameters<typeof busyLastPrecheck>[0]['job'], status: StatusRead, settings: SettingsRead = REWRITTEN) =>
    busyLastPrecheck({ hold: HOLD, job: j, status, settings });
  const scripted = statusOf({ slots: [['claude', 1, 0], ['scripted', 0, 1]] });
  const drain = pre(running, scripted);
  match((drain as { drain: string }).drain, /busy job .* under scripted .*scripted 0 \(1 busy\).*settings\.json slots scripted 0, claude 1/);
  deepEqual(pre(running, statusOf({ slots: [['claude', 1, 1]], jobProvider: 'claude' })), { run: true });
  deepEqual(pre(running, { error: 'boom' }), { run: true });
  deepEqual(pre(done, scripted), { run: true });
  deepEqual(pre({ error: 'podman broke' }, scripted), { run: true });
});

test('busyLastNotExercised names the job and host, the counts, the settings, R8.26 and R8.27 as a not-exercised note', () => {
  const t = busyLastNotExercised({ hold: HOLD, mismatch: 'M: scripted 0 (1 busy), settings.json slots scripted 0, claude 1', command: 'CMD', end: { ...job('completed', '2026-11-28T08:40:00Z'), conclusion: 'success' } });
  match(t, /^R5\.32's busy wait \(the busy Job finishes before its slot is removed\) was not exercised: the hold job .* was let finish before CMD \(completed with success \(started_at .*completed_at 2026-11-28T08:40:00Z\)\) because M: scripted 0 \(1 busy\), settings\.json slots scripted 0, claude 1; /);
  match(t, /Proposal R8\.26 keeps scripted out of every gh nibfin command and Proposal R8\.27 runs the e2e sandbox Runners on scripted, so runner remove claude cannot name that slot or count it as busy$/);
  doesNotMatch(t, /not reached/);
  match(t, new RegExp(HOLD.host));
});

test('judgeDrain: only a Job that ended with success and a wait that did not fail pass', () => {
  const done = { ...job('completed', '2026-11-28T08:40:00Z'), conclusion: 'success' } as HoldJob;
  deepEqual(judgeDrain({ hold: HOLD, end: done }), { finished: true });
  const problem = (o: Omit<Parameters<typeof judgeDrain>[0], 'hold'>) => (judgeDrain({ hold: HOLD, ...o }) as { problem: string }).problem;
  const killed = problem({ end: { ...done, conclusion: 'exit code 137' } });
  match(killed, /completed with exit code 137 \(started_at .*completed_at 2026-11-28T08:40:00Z\); this is not an R5\.32 verdict$/);
  match(problem({ end: job('in_progress') }), /: in_progress \(started_at .*completed_at none\)/);
  match(problem({ end: { error: 'podman broke' } }), /could not be read \(podman broke\)/);
  match(problem({ end: job('in_progress'), waitError: 'timed out after 900 s' }), /; the wait failed: timed out after 900 s; this is not an R5\.32 verdict$/);
  for (const t of [killed, problem({ end: { error: 'x' } })]) doesNotMatch(t, /^R5\.32/);
});

test('a nibfin-host that still runs after the last removal fails naming its service and container', async () => {
  const { out } = await run(
    () => {},
    both(countedAsClaude, (h, n) => {
      if (n === 2) h.nibfin.service = 'active';
    }),
  );
  match(out.reason, /^R5\.32: after the last slot was removed, nibfin-host-1-e2e\.service is active, expected it stopped; .*; R5\.32: after the last slot was removed, the container nibfin-host-1-e2e still exists/);
});

test('a hold that never shows its Shape Author is not reached, and no removal runs', async () => {
  const { h, out, removes } = await run((h) => {
    h.nibfin.logs.set = () => h.nibfin.logs;
  });
  match(out.reason, /^precondition not reached: no busy hold Job, so no runner remove was run: timed out after 300 s waiting for the host log /);
  deepEqual(removes, []);
  equal(h.repo(EXEC).issues[0]?.state, 'closed');
});

test('a hold that ended before the last removal is not reached and never a pass; one the first removal stopped is a failure', async () => {
  const end = (exitCode: number) => (h: Harness, n: number) => {
    if (n === 1) Object.assign(h.nibfin.containers[0] as object, { endedAt: Date.now(), exitCode });
  };
  const done = await run(() => {}, end(0));
  equal(done.out.status, 'failed');
  match(done.out.reason, /^precondition not reached: the hold job .* was not seen busy for the whole runner remove claude --count 3 --yes: .*was not running right before runner remove claude --delete-login --yes: completed with success/);
  doesNotMatch(done.out.reason, /\bR5\.32:/);
  const killed = await run(() => {}, end(137));
  match(killed.out.reason, /^R5\.32: the hold job .* ended with exit code 137 during runner remove claude --count 3 --yes, which must remove only idle slots; precondition not reached: .* completed with exit code 137/);
});

test('a Cloudflare login in the output of any removal fails R5.89 with its line, also when the command fails', async () => {
  const login = (at: number, code = 0) => (_h: Harness, n: number, r: ExecResult) => {
    if (n === at) Object.assign(r, { code, stderr: 'run wrangler login\n' });
  };
  const line = 'shows a Cloudflare login in the line "run wrangler login"; it must find the Worker without one: ';
  const first = await run(() => {}, both(countedAsClaude, login(1)));
  equal(first.out.status, 'failed');
  ok(first.out.reason.startsWith(`R5.89: runner remove claude --count 3 --yes ${line}remaining: `), first.out.reason);
  const last = await run(() => {}, both(countedAsClaude, login(2)));
  ok(last.out.reason.startsWith(`R5.89: runner remove claude --delete-login --yes ${line}`), last.out.reason);
  doesNotMatch(last.out.reason, /R(5\.3|6)/);
  const failed = await run(() => {}, both(countedAsClaude, login(2, 1)));
  ok(failed.out.reason.startsWith(`R5.89: runner remove claude --delete-login --yes ${line}`), failed.out.reason);
  match(failed.out.reason, /; R5\.31: runner remove claude --delete-login --yes exited 1: /);
});

test('a Worker other than the gist names fails R5.89 with both URLs, and the other checks still run', async () => {
  const elsewhere = 'https://nibfin-1.else.workers.dev';
  const differs = `R5.89: runner remove claude --delete-login --yes: host.nibfinHost.worker of gh nibfin status --json is ${WORKER}, but workerUrl in the owner's gist is ${elsewhere}`;
  equal((await run((h) => recordGist(h, elsewhere), countedAsClaude)).out.reason, differs);
  const twice = await run((h) => {
    recordGist(h, elsewhere);
    h.nibfin.revokes = false;
  }, countedAsClaude);
  ok(twice.out.reason.startsWith(`${differs}; R6.33: the Worker ${WORKER} had 2 registered host(s)`), twice.out.reason);
  const running = await run(
    (h) => recordGist(h, elsewhere),
    both(countedAsClaude, (h, n) => void (n === 2 && (h.nibfin.service = 'active'))),
  );
  ok(running.out.reason.startsWith(`${differs}; R5.32: after the last slot was removed, `), running.out.reason);
  // A failed last removal ends the scenario early, but not before this comparison.
  const failed = await run(
    (h) => recordGist(h, elsewhere),
    both(countedAsClaude, (_h, n, r) => void (n === 2 && (r.code = 1))),
  );
  ok(failed.out.reason.startsWith(`${differs}; R5.31: `), failed.out.reason);
});

test('an unreadable gist fails R5.89 with its cause and both removals still run', async () => {
  const { out, removes } = await run((h) => void (h.fake.gists = []), countedAsClaude);
  match(out.reason, /^R5\.89: the Worker of runner remove claude --delete-login --yes cannot be compared with the owner's gist: worker gist: GET \/gists listed 0 gist\(s\) for owner/);
  doesNotMatch(out.reason, /R(5\.3|6)\d*:/);
  equal(removes.length, 2);
});

test('checkWorkerOfGist names the source that was read, and a missing Worker is never a pass', () => {
  const problems = (o: { worker?: string; source?: string }) => {
    const c = new Check();
    checkWorkerOfGist(c, { command: 'CMD', worker: o.worker, source: o.source, gist: { record: { workerUrl: WORKER, extraKeys: [], problems: [] } } });
    return c.problems;
  };
  deepEqual(problems({ worker: `${WORKER}/` }), []);
  deepEqual(problems({}), [`R5.89: CMD: host.nibfinHost.worker of gh nibfin status --json names no Worker, but workerUrl in the owner's gist is ${WORKER}`]);
  deepEqual(problems({ worker: 'https://w', source: 'the record' }), [`R5.89: CMD: the record is https://w, but workerUrl in the owner's gist is ${WORKER}`]);
});

test('when status cannot be read before the last removal, the Worker the nibfin step recorded is compared and named as the source', async () => {
  const { out, removes } = await run(
    (h) => recordGist(h, 'https://nibfin-1.else.workers.dev'),
    (h, n) => {
      const answer = h.nibfin.ghNibfin.bind(h.nibfin);
      if (n === 1) h.nibfin.ghNibfin = (args) => (args[0] === 'status' ? { code: 1, stdout: '', stderr: 'boom' } : answer(args));
    },
    { nibfinHost: { worker: WORKER } },
  );
  equal(removes.length, 2);
  ok(
    out.reason.includes(
      `R5.89: runner remove claude --delete-login --yes: the Worker the nibfin step recorded (status could not be read before this command) is ${WORKER}, but workerUrl in the owner's gist is https://nibfin-1.else.workers.dev`,
    ),
    out.reason,
  );
});
