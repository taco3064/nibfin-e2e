import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeError,
  errorKeysOn,
  flagDiff,
  keyComparison,
  normalDefault,
  sidesToRetry,
  statusErrorKeys,
  statusKeyVerdict,
} from '../../scenarios/management/dashboard.ts';
import { releaseSteps } from '../../scenarios/management/image-release.ts';
import {
  newEnabledUnits,
  wslconfigChanges,
} from '../../scenarios/management/runner-add-setup.ts';
import {
  CI_HISTORY_NOTE,
  RULESET_ITEMS,
  completionProblems,
  namesNoCiJob,
  namesNoRulesetsPlan,
  namesRebaseOnly,
  namesRulesetItems,
  noCiJobLine,
  provisioningRulesetItems,
  provisioningRulesetJudgment,
  rulesetGaps,
  snapshotProblems,
} from '../../scenarios/management/init-settings.ts';
import type { Rule } from '../../scenarios/management/init-settings.ts';
import {
  newCronEntries,
  newTimerUnits,
  newTimers,
  hostUnitProblem,
  periodicTriggers,
  runnerNoPeriodic,
} from '../../scenarios/management/runner-no-periodic.ts';
import { changedKeys } from '../../scenarios/management/upgrade.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { judgeConfirmPreview, stripTerminal } from '../../scenarios/management/labels.ts';
import { commandTreeProblems, forbiddenLines, statusTitles, wording } from '../../scenarios/management/wording.ts';
import { holdTitle } from '../../scenarios/lib/hold.ts';
import { WAITING_TITLE } from '../../scenarios/management/status-jobs.ts';
import { context } from './fake.ts';
import { setup } from './kit.ts';

test('Dashboard flags compare by name and by the default cobra prints', () => {
  const help = 'Flags:\n      --count int   n (default 2)\n  -h, --help    help\n      --yes     y\n';
  deepEqual(
    flagDiff(help, {
      path: 'runner add',
      flags: [
        { name: 'count', default: 2 },
        { name: 'yes', default: false },
      ],
    }),
    [],
  );
  deepEqual(flagDiff(help, { path: 'runner add', flags: [{ name: 'count', default: '3' }, { name: 'yes' }] }), [
    '--count default is "2" in --help and "3" in /api/commands',
  ]);
  match(
    flagDiff(help, { path: 'runner add', flags: [{ name: 'count', default: 2 }] }).join(),
    /flags in --help \[count, yes\] differ from \/api\/commands \[count\]/,
  );
  deepEqual(
    [normalDefault(false), normalDefault(0), normalDefault(''), normalDefault('x'), normalDefault(['a'])],
    ['', '', '', 'x', '[a]'],
  );
});

test('a description ending in (default …) is not a printed default', () => {
  const usage = 'slots (default 1 on a new host; kept otherwise)';
  const help = `Flags:\n      --slots int   ${usage}\n`;
  deepEqual(flagDiff(help, { path: 'x', flags: [{ name: 'slots', default: '', usage }] }), []);
  const both = `Flags:\n      --slots int   ${usage} (default 2)\n`;
  const r = flagDiff(both, { path: 'x', flags: [{ name: 'slots', default: '3', usage }] }).join();
  match(r, /"2" in --help and "3" in \/api\/commands/);
  match(r, /description in \/api\/commands: .*default 1 on a new host/);
  match(
    flagDiff(help, { path: 'x', flags: [{ name: 'slots', default: '' }] }).join(),
    /default is "1 on a new host; kept otherwise"/,
  );
  match(
    flagDiff('Flags:\n      --n int   n (default 2)\n', { path: 'x', flags: [{ name: 'n', default: '3', usage: 'n' }] }).join(),
    /"2" in --help and "3"/,
  );
});

// A schema shaped like gh-nibfin's status.schema.json: two views, optional *Error keys pointing at op.Error.
const STATUS_SCHEMA = {
  oneOf: [{ $ref: '#/$defs/status.PersonView' }, { $ref: '#/$defs/status.RepoView' }],
  $defs: {
    'op.Error': {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' } },
      required: ['code', 'message'],
    },
    'status.PersonView': {
      type: 'object',
      properties: {
        host: { type: 'string' },
        user: { type: 'string' },
        userError: { $ref: '#/$defs/op.Error' },
        repos: { type: 'array' },
        issuesError: { $ref: '#/$defs/op.Error' },
        lastError: { type: 'string' },
      },
      required: ['host', 'repos', 'lastError'],
    },
    'status.RepoView': {
      type: 'object',
      properties: { repo: { type: 'string' }, permissionError: { $ref: '#/$defs/op.Error' } },
      required: ['repo'],
    },
  },
};
const ERROR_KEYS = ['issuesError', 'permissionError', 'userError'];
const searchFailed = { code: 'github.search_failed', message: 'HTTP 502 from search/issues' };

test('status error keys come from the schema: optional *Error properties of the root and its branches', () => {
  deepEqual(statusErrorKeys(STATUS_SCHEMA), ERROR_KEYS);
  deepEqual(
    statusErrorKeys({ type: 'object', properties: { aError: {}, bError: {}, c: {} }, required: ['bError'] }),
    ['aError'],
  );
  deepEqual(statusErrorKeys(null), []);
  deepEqual(errorKeysOn({ host: 'h', issuesError: searchFailed }, ERROR_KEYS), ['issuesError']);
  deepEqual(keyComparison(['host', 'issuesError'], ['host'], ERROR_KEYS), { equal: true });
});

test('R5.20 status keys: equal keys pass with no notes and no retry', () => {
  const r = { host: 'h', user: 'u', repos: [], lastError: '' };
  deepEqual(sidesToRetry(r, { ...r }, ERROR_KEYS), []);
  deepEqual(statusKeyVerdict({ first: { cli: r, dashboard: { ...r } }, retry: {}, errorKeys: ERROR_KEYS }), {
    runState: [],
    notes: [],
  });
});

test('R5.20 status keys: a one-sided error key the retry clears is compared on the retry and named', () => {
  const r = { host: 'h', user: 'u', repos: [], lastError: '' };
  const dash = { ...r, issuesError: searchFailed };
  deepEqual(sidesToRetry(r, dash, ERROR_KEYS), ['Dashboard']);
  const v = statusKeyVerdict({ first: { cli: r, dashboard: dash }, retry: { dashboard: { ...r } }, errorKeys: ERROR_KEYS });
  deepEqual(v.runState, []);
  equal(v.problem, undefined);
  deepEqual(v.notes, [
    'Dashboard first read carried issuesError github.search_failed: HTTP 502 from search/issues; one more read did not',
  ]);
});

test('R5.20 status keys: a one-sided error key that persists is run state naming side, key, code and message', () => {
  const r = { host: 'h', user: 'u', repos: [], lastError: '' };
  const cli = { host: 'h', repos: [], lastError: '', userError: { code: 'github.user_read', message: 'HTTP 401' } };
  deepEqual(sidesToRetry(cli, r, ERROR_KEYS), ['status --json']);
  const v = statusKeyVerdict({ first: { cli, dashboard: r }, retry: { cli: { ...cli } }, errorKeys: ERROR_KEYS });
  deepEqual(v.runState, ['status --json carries userError github.user_read: HTTP 401 after one more read']);
  // Neither userError nor the user key missing beside it is an R5.20 verdict.
  equal(v.problem, undefined);
});

test('R5.20 status keys: the same error key on both sides is not retried and is named on each side', () => {
  const r = { host: 'h', repos: [], lastError: '', issuesError: searchFailed };
  const d = { ...r, issuesError: { code: 'github.search_failed', message: 'HTTP 503' } };
  deepEqual(sidesToRetry(r, d, ERROR_KEYS), []);
  const v = statusKeyVerdict({ first: { cli: r, dashboard: d }, retry: {}, errorKeys: ERROR_KEYS });
  deepEqual(v.runState, []);
  equal(v.problem, undefined);
  deepEqual(v.notes, [
    'both sides carry issuesError: status --json issuesError github.search_failed: HTTP 502 from search/issues; Dashboard issuesError github.search_failed: HTTP 503',
  ]);
});

test('R5.20 status keys: an extra non-error key still fails R5.20 with both key lists', () => {
  const r = { host: 'h', repos: [], lastError: '' };
  const v = statusKeyVerdict({ first: { cli: r, dashboard: { ...r, extra: 1 } }, retry: {}, errorKeys: ERROR_KEYS });
  deepEqual(v.runState, []);
  equal(
    v.problem,
    'the Dashboard status result has keys [extra, host, lastError, repos], status --json [host, lastError, repos]',
  );
  // A persisting one-sided error does not hide an extra non-error key on the same side.
  const e = statusKeyVerdict({
    first: { cli: r, dashboard: { ...r, extra: 1, issuesError: searchFailed } },
    retry: { dashboard: { ...r, extra: 1, issuesError: searchFailed } },
    errorKeys: ERROR_KEYS,
  });
  equal(e.runState.length, 1);
  match(e.problem ?? '', /Dashboard status result has keys \[extra, host, lastError, repos\]/);
});

test('R5.20 status keys: an error without code or message is named as unreadable', () => {
  equal(describeError('issuesError', {}), 'issuesError (code and message unreadable: {})');
  equal(describeError('issuesError', { code: 'x' }), 'issuesError (code and message unreadable: {"code":"x"})');
  match(describeError('issuesError', 'z'.repeat(500)), /^issuesError \(code and message unreadable: "z{199}…\)$/);
  equal(describeError('issuesError', undefined), 'issuesError (code and message unreadable: undefined)');
  const v = statusKeyVerdict({
    first: { cli: { host: 'h', issuesError: null }, dashboard: { host: 'h' } },
    retry: { cli: { host: 'h', issuesError: null } },
    errorKeys: ERROR_KEYS,
  });
  deepEqual(v.runState, ['status --json carries issuesError (code and message unreadable: null) after one more read']);
});

test('release publishing in CI is found; release downloads are not', () => {
  deepEqual(
    releaseSteps(
      'run: gh release create v1\nuses: softprops/action-gh-release@v2\ncurl https://github.com/a/b/releases/download/v1/x\n',
    ),
    ['run: gh release create v1', 'uses: softprops/action-gh-release@v2'],
  );
  deepEqual(releaseSteps('run: go build ./...\n'), []);
  deepEqual(releaseSteps('run: gh api repos/o/r/releases -f tag=v1'), ['run: gh api repos/o/r/releases -f tag=v1']);
});

test('host diffs: new enabled units and changed .wslconfig keys', () => {
  const before = {
    platform: 'linux' as const,
    units: [{ name: 'a.service', state: 'enabled' }],
    linger: 'no',
    systemFiles: [],
    readAt: 0,
    pathDirs: [],
  };
  const now = {
    ...before,
    units: [...before.units, { name: 'n-1.service', state: 'enabled' }, { name: 'x.service', state: 'disabled' }],
  };
  deepEqual(newEnabledUnits(before, now), ['n-1.service']);
  // An image that already enables a global user unit before runner add (read without a manager): it is not new.
  const image = {
    ...before,
    units: [
      { name: 'gpg-agent.socket', state: 'enabled' },
      { name: 'late.service', state: 'disabled' },
    ],
  };
  const after = {
    ...image,
    units: [
      { name: 'gpg-agent.socket', state: 'enabled' },
      { name: 'late.service', state: 'enabled' },
      { name: 'n-1.service', state: 'enabled' },
    ],
  };
  deepEqual(newEnabledUnits(image, after), ['late.service', 'n-1.service']);
  const w = wslconfigChanges(
    '[wsl2]\nnestedVirtualization=true\nmemory=4GB\n',
    '[wsl2]\nnestedVirtualization=true\nvmIdleTimeout=-1\n',
  );
  deepEqual([w.changed, w.added, w.now.wsl2?.vmidletimeout], [['[wsl2] memory'], ['[wsl2] vmidletimeout'], '-1']);
});

test('host diffs: a .wslconfig that differs only in formatting is unchanged (Proposal R5.16)', () => {
  const kept = wslconfigChanges(
    '[wsl2]\nnestedVirtualization=true\nvmIdleTimeout=-1\n',
    '\r\n[WSL2]\r\n  vmidletimeout = -1 \r\n# note\r\nNestedVirtualization=true\r\n',
  );
  deepEqual([kept.changed, kept.added], [[], []]);
  const lost = wslconfigChanges('[wsl2]\nvmIdleTimeout=-1\n', '[wsl2]\n');
  deepEqual([lost.changed, lost.added], [['[wsl2] vmidletimeout'], []]);
});

test('upgrade helpers: settings changes name keys only', () => {
  deepEqual(changedKeys({ env: { T: 's1' }, a: 1 }, { env: { T: 's2' }, a: 1, b: 2 }), ['b', 'env']);
  deepEqual(changedKeys(undefined, undefined), []);
});

test('wording: Pool, Runner, slot and 工作槽 as words, any case; identifiers are not words', () => {
  deepEqual(forbiddenLines('Add Runners\nmanage the Pool\npools of runners\nspool file\nthe slot is free\n工作槽已滿\nstation: 2 concurrent jobs\n'), [
    'Add Runners',
    'manage the Pool',
    'pools of runners',
    'the slot is free',
    '工作槽已滿',
  ]);
  deepEqual(forbiddenLines('verificationSlots: 1\nslotted\nrunnerless\n'), []);
});

test('wording: a word in a filesystem path segment is not a word; prose on the same line still is', () => {
  deepEqual(
    forbiddenLines(
      '/home/runner/.config/containers/systemd/nibfin-host-1-e2e.container\nC:\\Users\\runner\\AppData\\x\n/srv/my-pool-1/x\n',
    ),
    [],
  );
  deepEqual(forbiddenLines('wrote /home/runner/x for the Runner\nRunners: /home/x\n'), [
    'wrote /home/runner/x for the Runner',
    'Runners: /home/x',
  ]);
});

const hold = { number: 901, title: holdTitle(600) };
const waiting = { number: 902, title: WAITING_TITLE };
const statusText = 'Station: 2 concurrent jobs\n  #901 ' + hold.title + '  [pause]\n    blocked by: o/r#902 ' + WAITING_TITLE + '\n';

test('wording: Issue titles that status prints are not judged, the rest of the output still is', () => {
  deepEqual(forbiddenLines(statusText, [hold, waiting]), []);
  equal(forbiddenLines(statusText).length, 2);
  deepEqual(forbiddenLines(statusText + 'Runners: 2\n', [hold, waiting]), ['Runners: 2']);
  deepEqual(forbiddenLines('  #901 ' + hold.title + '  [pending … slot]\n', [hold]), ['#901 ' + hold.title + '  [pending … slot]']);
  deepEqual(forbiddenLines('  #5 Pool\nthe Pool is full\n', [{ number: 5, title: 'Pool' }]), ['the Pool is full']);
  deepEqual(forbiddenLines('  #5 a Runner\n', [{ number: 5, title: 'a\u0007 Runner' }]), []);
});

test('wording: statusTitles reads the person and repository shapes and skips malformed entries', () => {
  const person = {
    repos: [{ issues: [{ number: 1, title: 'a', blockedBy: [{ repo: 'o/r', number: 2, title: 'b' }, { number: '3', title: 'c' }] }, { number: 4 }, null] }, 7],
  };
  deepEqual(statusTitles(JSON.stringify(person)), [
    { number: 1, title: 'a' },
    { number: 2, title: 'b' },
  ]);
  deepEqual(statusTitles(JSON.stringify({ issues: [{ number: 5, title: 'e' }] })), [{ number: 5, title: 'e' }]);
  deepEqual(statusTitles('not json'), []);
  deepEqual(statusTitles('null'), []);
  deepEqual(statusTitles('{"issues":"x","repos":3}'), []);
});

const helpOf = (commands: string[], flags: string[] = []) =>
  `${commands.length ? `Available Commands:\n${commands.map((x) => `  ${x}  does it`).join('\n')}\n\n` : ''}${flags.length ? `Flags:\n${flags.map((f) => `      --${f}   x`).join('\n')}\n` : ''}`;
const tree = (over: Record<string, string> = {}) =>
  new Map<string, string>(
    Object.entries({
      '': helpOf(['init', 'station', 'status']),
      station: helpOf(['add', 'code', 'list', 'remove', 'revoke']),
      'station add': helpOf([], ['jobs', 'memory', 'dedicated', 'verification-jobs', 'code', 'yes']),
      'station remove': helpOf([], ['delete-login', 'yes']),
      ...over,
    }),
  );

test('wording R5.103: the command tree has station and no runner or host command', () => {
  deepEqual(commandTreeProblems(tree()), []);
  match(commandTreeProblems(tree({ '': helpOf(['init', 'runner', 'station', 'host']) })).join('; '), /still lists the runner command.*still lists the host command/);
  match(commandTreeProblems(tree({ '': helpOf(['init', 'runner']) })).join('; '), /the root lists init, runner, expected station; the root still lists the runner command/);
  match(commandTreeProblems(tree({ station: helpOf(['add', 'remove', 'list', 'revoke', 'sync']) })).join('; '), /station lists add, list, remove, revoke, sync; missing code; unexpected sync/);
  match(commandTreeProblems(tree({ 'station add': helpOf([], ['jobs', 'yes']) })).join('; '), /station add --help lacks --memory, --dedicated, --verification-jobs, --code; it has --jobs, --yes/);
  match(commandTreeProblems(tree({ 'station remove': helpOf([], ['yes']) })).join('; '), /station remove --help lacks --delete-login/);
});

// ---- confirm-preview (Proposal R5.21) -----------------------------------------

const hostStatus = (jobs = 4, providers: string[] = ['scripted'], auto = false) =>
  parseHostStatus(
    JSON.stringify({
      host: {
        nibfinHost: {
          installed: true,
          name: 'desk-1',
          shared: { total: jobs, busy: 0 },
          jobsAuto: auto,
          slots: providers.map((provider) => ({ provider, total: jobs, busy: 0 })),
          jobs: [],
        },
      },
      nibfin: { path: 'worker', host: 'present' },
    }),
  );
const PIPE = { code: 1, stdout: '', stderr: 'confirmation_required: station add needs confirmation; rerun with --yes\n' };
const NOT_EXERCISED = /^not exercised: gh refused with confirmation_required even under a pseudo-terminal \(util-linux script\), so the plan preview and the "n" answer were not seen/;
const ESC = '\u001b';
const PLAN = {
  code: 1,
  stdout: `${ESC}[?25l${ESC}[6nstation add will:\r\n  - add claude\r\n${ESC}[1;32m?${ESC}[0m ${ESC}[1mApply this plan?${ESC}[0m ${ESC}[36m(y/N)${ESC}[0m n\r\n`,
  stderr: '',
};

test('confirm-preview: a plan with terminal sequences and CRLF that ends cancelled passes', () => {
  const ended = { ...PLAN, stdout: `${PLAN.stdout}station add cancelled\r\n` };
  deepEqual(judgeConfirmPreview(ended, hostStatus(), hostStatus()), []);
  equal(stripTerminal(`${ESC}[1;32m?${ESC}[0m a\r\n${ESC}]0;title\u0007b`), '? a\nb');
});

test('confirm-preview: a plan that does not end cancelled, or beside a changed station, fails', () => {
  const open = judgeConfirmPreview(PLAN, hostStatus(), hostStatus());
  equal(open.length, 1);
  match(open[0] as string, /^answering no to the plan did not end cancelled: /);
  const changed = judgeConfirmPreview({ ...PLAN, stdout: `${PLAN.stdout}station add cancelled\r\n` }, hostStatus(4), hostStatus(5));
  equal(changed.length, 1);
  match(changed[0] as string, /^station add claude without --yes changed the station from /);
  match(judgeConfirmPreview({ ...PLAN, stdout: `station add will:\r\n${ESC}[1mApply this plan?${ESC}[0m\r\nstation add cancelled` }, hostStatus(), hostStatus()).join(';'), /^$/);
});

test('confirm-preview: a run that hit the time bound fails with the timeout named', () => {
  const stuck = { code: 124, stdout: PLAN.stdout, stderr: '\ntimed out after 90000 ms under a pseudo-terminal\n' };
  const problems = judgeConfirmPreview(stuck, hostStatus(), hostStatus());
  equal(problems.length, 1);
  match(problems[0] as string, /did not end after the "n" answer and was stopped at the time bound: [\s\S]*timed out after 90000 ms/);
});

test('confirm-preview: a pipe shows no plan, so the preview half is reported not exercised and nothing else', () => {
  const problems = judgeConfirmPreview(PIPE, hostStatus(), hostStatus());
  equal(problems.length, 1);
  match(problems[0] as string, NOT_EXERCISED);
  // The refusal alone never claims a plan was shown.
  ok(!problems.some((p) => /showed its plan/.test(p)));
});

test('confirm-preview: a changed station is an R5.21 failure beside the not-exercised entry', () => {
  const jobs = judgeConfirmPreview(PIPE, hostStatus(4), hostStatus(5));
  equal(jobs.length, 2);
  match(jobs[0] as string, /^station add claude without --yes changed the station from \{"jobs":4,"jobsAuto":false,"providers":\["scripted"\],"name":"desk-1"\} to \{"jobs":5,/);
  match(jobs[1] as string, NOT_EXERCISED);
  match(judgeConfirmPreview(PIPE, hostStatus(), hostStatus(4, ['scripted', 'claude']))[0] as string, /changed the station from .* to .*"providers":\["claude","scripted"\]/);
  match(judgeConfirmPreview(PIPE, hostStatus(), hostStatus(4, ['scripted'], true))[0] as string, /"jobsAuto":false.* to .*"jobsAuto":true/);
});

test('confirm-preview: an exit 0 or another error is no confirmation', () => {
  match(judgeConfirmPreview({ code: 0, stdout: 'jobs: 4\n', stderr: '' }, hostStatus(), hostStatus())[0] as string, /^station add claude without --yes exited 0 instead of waiting for a confirmation: /);
  const other = judgeConfirmPreview({ code: 1, stdout: '', stderr: 'podman_missing: install Podman\n' }, hostStatus(), hostStatus());
  equal(other.length, 1);
  match(other[0] as string, /^station add claude without --yes failed with something other than the confirmation .*podman_missing/);
});

test('confirm-preview: a plan shown on a terminal counts as the preview when it names the command and ends cancelled', () => {
  const plan = 'station add will:\n  install nibfin-host for claude\nApply this plan? (y/N) n\ncancelled: station add cancelled\n';
  deepEqual(judgeConfirmPreview({ code: 1, stdout: '', stderr: plan }, hostStatus(), hostStatus()), []);
  const notRefused = judgeConfirmPreview({ code: 1, stdout: '', stderr: 'station add will:\nApply this plan? (y/N) y\n' }, hostStatus(), hostStatus());
  equal(notRefused.length, 1);
  match(notRefused[0] as string, /^answering no to the plan did not end cancelled/);
});

// ---- runner-no-periodic (Proposal R5.17) ----------------------------------------

const u = (name: string, state = 'enabled') => ({ name, state });

test('newTimerUnits: new .timer unit files in any state; other new units and old timers are not counted', () => {
  deepEqual(
    newTimerUnits(
      [u('a.timer', 'static'), u('x.service')],
      [u('a.timer', 'enabled'), u('b.timer', 'disabled'), u('nibfin-1.service'), u('x.service')],
    ),
    [u('b.timer', 'disabled')],
  );
});

test('newTimers: a transient timer is new; an image timer only loaded later is not', () => {
  deepEqual(newTimers({ timers: [], units: [u('logrotate.timer', 'static')] }, ['logrotate.timer', 'run-u7.timer']), [
    'run-u7.timer',
  ]);
  deepEqual(newTimers({ timers: ['run-u1.timer'], units: [] }, ['run-u1.timer']), []);
});

test('newCronEntries: all four availability transitions', () => {
  deepEqual(
    newCronEntries(
      { available: true, entries: ['@daily a'] },
      { available: true, entries: ['@daily a', '*/5 * * * * b'] },
    ).problems,
    ['the crontab gained the entry "*/5 * * * * b"'],
  );
  const absent = newCronEntries({ available: false, evidence: 'e1' }, { available: false, evidence: 'e2' });
  deepEqual(absent, { problems: [], evidence: 'cron not installed before (e1) or after (e2)' });
  match(
    newCronEntries({ available: false, evidence: 'e1' }, { available: true, entries: ['@hourly c'] }).problems.join(),
    /cron was not installed before runner add \(e1\) and is now, with the entries \["@hourly c"\]/,
  );
  match(
    newCronEntries({ available: true, entries: [] }, { available: false, evidence: 'e2' }).problems.join(),
    /readable before runner add but cron now reads as not installed \(e2\); the reads disagree/,
  );
});

const HOST_UNIT = 'nibfin-host-1-e2e.service';

test("hostUnitProblem: nibfin-host's own unit must be listed, and be new where a baseline is given", () => {
  const unit = u(HOST_UNIT, 'generated');
  equal(hostUnitProblem(HOST_UNIT, [u('a.service'), unit]), undefined);
  equal(hostUnitProblem(HOST_UNIT, [u('a.service'), unit], [u('a.service')]), undefined);
  // Another new unit is no proof.
  match(
    hostUnitProblem(HOST_UNIT, [u('a.service'), u('b.service')], [u('a.service')]) ?? '',
    /do not list nibfin-host-1-e2e\.service.*listed: a\.service, b\.service/,
  );
  match(hostUnitProblem(HOST_UNIT, [unit], [unit]) ?? '', /listed nibfin-host-1-e2e\.service already before runner add/);
});

/** runner-no-periodic on a host whose user manager now lists `units` and `timers`; on Windows the VM does. */
async function noPeriodic(platform: 'linux' | 'windows', units: string[], timers: string[] = [], crontab = 'present') {
  const answer = (command: string) => {
    if (command.includes('list-unit-files')) return { stdout: units.map((x) => `${x} generated -\n`).join('') };
    if (command.includes('list-timers')) return { stdout: timers.map((x) => `- - - - ${x} x.service\n`).join('') };
    if (command.includes('crontab=present')) return { stdout: `nibfin-e2e:crontab=${crontab}\n` };
    return command.endsWith('crontab -l') ? { code: 1, stderr: 'no crontab for u' } : undefined;
  };
  const h = setup({ respond: (argv) => (argv[0] === 'powershell' ? { stdout: '[]' } : answer(argv.join(' '))) });
  const base = { units: [u('a.service')], timers: [], cron: { available: true, entries: [] }, manager: true };
  const hostBefore =
    platform === 'linux'
      ? { platform, units: base.units, linger: 'no', systemFiles: [], readAt: 1, pathDirs: [], periodic: base }
      : { platform, wslconfig: null, tasks: [], requestsOverride: { ok: true, output: '' }, vm: base };
  const ctx = context(h.kit.github, {
    exec: (argv, o) => h.kit.exec(argv, o),
    target: { ghNibfinCommit: 'a'.repeat(40), platform, realAi: false },
    facts: () => ({ commands: [], imageDigest: 'sha256:x', runnerCount: 2, hostBefore }),
  });
  return runnerNoPeriodic.run(ctx);
}

for (const platform of ['linux', 'windows'] as const)
  test(`runner-no-periodic on ${platform} needs nibfin-host's unit in the list and reports a new timer`, async () => {
    const passed = await noPeriodic(platform, ['a.service', HOST_UNIT]);
    equal(passed.status, 'passed', passed.reason);
    match(passed.reason, /nibfin-host-1-e2e\.service/);
    const missing = await noPeriodic(platform, ['a.service', 'other.service']);
    equal(missing.status, 'failed');
    match(missing.reason, /R5\.17: .*do not list nibfin-host-1-e2e\.service.*listed: a\.service, other\.service/);
    const timer = await noPeriodic(platform, ['a.service', HOST_UNIT], ['0123abcd.timer']);
    equal(timer.status, 'failed');
    match(timer.reason, /lists the timer 0123abcd\.timer, which was not there before runner add/);
  });

for (const platform of ['linux', 'windows'] as const)
  test(`runner-no-periodic on ${platform}: cron reads that disagree are not judged, a timer beside them is`, async () => {
    const disagree = await noPeriodic(platform, ['a.service', HOST_UNIT], [], 'absent');
    equal(disagree.status, 'failed');
    match(disagree.reason, /R5\.17: .*the reads disagree/);
    equal(disagree.failedRules, undefined);
    const timer = await noPeriodic(platform, ['a.service', HOST_UNIT], ['0123abcd.timer']);
    deepEqual(timer.failedRules, ['R5.17']);
  });

test('periodicTriggers: logon and event triggers without repetition pass; time, daily, idle, unknown and repeating ones are flagged', () => {
  const t = (triggers: string[], repetitions = triggers.map(() => '')) =>
    periodicTriggers({ actions: [], triggers, repetitions });
  deepEqual(t(['MSFT_TaskLogonTrigger', 'MSFT_TaskEventTrigger'], ['', 'PT0S']), []);
  for (const k of ['MSFT_TaskTimeTrigger', 'MSFT_TaskDailyTrigger', 'MSFT_TaskIdleTrigger', 'MSFT_TaskSomethingNew']) {
    deepEqual(t([k]), [`trigger ${k} is neither a logon nor an event trigger`]);
  }
  deepEqual(t(['MSFT_TaskLogonTrigger'], ['PT5M']), ['trigger MSFT_TaskLogonTrigger repeats every PT5M']);
  match(t(['MSFT_TaskLogonTrigger'], []).join(), /trigger repetitions could not be read \(0 for 1 triggers\)/);
});

test("init settings: the merge-method change to rebase only passes in init's own words", () => {
  equal(
    namesRebaseOnly(
      'ruleset e2e-init-settings: turn off require branches to be up to date\nallow merge methods rebase only\nbranch protection on main: strict off\n',
    ),
    true,
  );
  equal(namesRebaseOnly('Merge methods: rebase only'), true);
});

test('init settings: output naming no merge-method change fails the rebase-only check', () => {
  equal(
    namesRebaseOnly(
      'ruleset e2e-init-settings: turn off require branches to be up to date\nbranch protection on main: strict off\n',
    ),
    false,
  );
  equal(namesRebaseOnly(''), false);
  equal(namesRebaseOnly('delete branch on merge: off'), false);
});

/** The ruleset gh-nibfin creates on a main with no ruleset (Proposal R5.76). */
const initRules = (): Rule[] => [
  {
    type: 'pull_request',
    parameters: {
      required_approving_review_count: 0,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_review_thread_resolution: true,
      allowed_merge_methods: ['merge', 'squash', 'rebase'],
    },
  },
  {
    type: 'required_status_checks',
    parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'test' }] },
  },
  { type: 'non_fast_forward' },
  { type: 'deletion' },
];
const texts = (fs: { text: string }[]) => fs.map((f) => f.text);
const withParams = (rules: Rule[], type: string, params: Record<string, unknown>): Rule[] =>
  rules.map((r) => (r.type === type ? { ...r, parameters: { ...r.parameters, ...params } } : r));

test('rulesetGaps: an init-like ruleset passes, also without allowed_merge_methods', () => {
  deepEqual(rulesetGaps(initRules(), ['test'], true, 'traditional'), []);
  const unlisted = initRules().map((r) =>
    r.type === 'pull_request' ? { ...r, parameters: { ...r.parameters, allowed_merge_methods: undefined } } : r,
  );
  deepEqual(rulesetGaps(JSON.parse(JSON.stringify(unlisted)) as Rule[], ['test'], true, 'traditional'), []);
});

test('rulesetGaps names each missing rule or setting, a limited merge-method list, strict true and a missing test', () => {
  for (const type of ['pull_request', 'required_status_checks', 'non_fast_forward', 'deletion']) {
    const gaps = rulesetGaps(
      initRules().filter((r) => r.type !== type),
      ['test'],
      false,
      'traditional',
    );
    equal(gaps.length, 1, type);
    match(gaps[0]?.text ?? '', new RegExp(`no ${type} rule`), type);
  }
  const one = (rules: Rule[], created = true) => texts(rulesetGaps(rules, ['test'], created, 'traditional'));
  deepEqual(one(withParams(initRules(), 'pull_request', { dismiss_stale_reviews_on_push: false })), [
    'pull_request dismiss_stale_reviews_on_push is false, expected true',
  ]);
  match(one(withParams(initRules(), 'pull_request', { required_review_thread_resolution: false })).join(), /required_review_thread_resolution is false/);
  match(one(withParams(initRules(), 'pull_request', { required_approving_review_count: 1 })).join(), /required_approving_review_count is 1, expected 0/);
  deepEqual(one(withParams(initRules(), 'pull_request', { required_approving_review_count: 1 }), false), []);
  match(one(withParams(initRules(), 'pull_request', { allowed_merge_methods: ['rebase'] })).join(), /allowed_merge_methods is \["rebase"\], expected not limited/);
  match(
    one(withParams(initRules(), 'required_status_checks', { strict_required_status_checks_policy: true })).join(),
    /strict_required_status_checks_policy is true, expected false/,
  );
  const noTest = rulesetGaps(withParams(initRules(), 'required_status_checks', { required_status_checks: [{ context: 'lint' }] }), ['test'], false, 'traditional');
  equal(noTest.length, 1);
  match(noTest[0]?.text ?? '', /requires \[lint\], missing the CI job test/);
  equal(noTest[0]?.ci, true);
  equal(rulesetGaps(initRules().filter((r) => r.type !== 'required_status_checks'), ['test'], false, 'traditional')[0]?.ci, true);
  equal(rulesetGaps(initRules().filter((r) => r.type !== 'deletion'), ['test'], false, 'traditional')[0]?.ci, undefined);
});

test("rulesetGaps with 'none': no required check passes; a present one is named under R5.77", () => {
  const without = initRules().filter((r) => r.type !== 'required_status_checks');
  deepEqual(rulesetGaps(without, 'none', true, 'traditional'), []);
  deepEqual(rulesetGaps(withParams(initRules(), 'required_status_checks', { required_status_checks: [] }), 'none', true, 'traditional'), []);
  const present = rulesetGaps(initRules(), 'none', true, 'traditional');
  deepEqual(present.map((f) => f.rule), ['R5.77']);
  match(present[0]?.text ?? '', /requires \[test\], expected no required status check/);
  match(texts(rulesetGaps(without.filter((r) => r.type !== 'non_fast_forward'), 'none', false, 'traditional')).join(), /no non_fast_forward rule/);
});

test('rulesetGaps in the default mode: no required check is asked for, and one init made is named under R5.76', () => {
  const unchecked = initRules().filter((r) => r.type !== 'required_status_checks');
  deepEqual(rulesetGaps(unchecked, [], true, 'default'), []);
  deepEqual(rulesetGaps(withParams(initRules(), 'required_status_checks', { required_status_checks: [] }), [], true, 'default'), []);
  const strict = withParams(initRules(), 'required_status_checks', { strict_required_status_checks_policy: true });
  const made = rulesetGaps(strict, [], true, 'default');
  deepEqual(made.map((f) => f.rule), ['R5.76']);
  match(made[0]?.text ?? '', /init requires a status check in the default delivery mode: .*\[test\]/);
  deepEqual(rulesetGaps(strict, [], false, 'default'), []);
  match(texts(rulesetGaps(unchecked.filter((r) => r.type !== 'deletion'), [], true, 'default')).join(), /no deletion rule/);
});

/** The seeded ruleset of the drift step, and gh-nibfin's completion of it. */
const seedRules = (): Rule[] => [
  {
    type: 'pull_request',
    parameters: {
      required_approving_review_count: 0,
      dismiss_stale_reviews_on_push: false,
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_review_thread_resolution: false,
      allowed_merge_methods: ['merge', 'squash', 'rebase'],
    },
  },
  {
    type: 'required_status_checks',
    parameters: {
      strict_required_status_checks_policy: true,
      do_not_enforce_on_create: false,
      required_status_checks: [{ context: 'e2e-init-settings' }],
    },
  },
  { type: 'required_linear_history' },
];
const completed = (): Rule[] => [
  {
    type: 'pull_request',
    parameters: {
      required_approving_review_count: 0,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_review_thread_resolution: true,
      allowed_merge_methods: ['merge', 'squash', 'rebase'],
    },
  },
  {
    type: 'required_status_checks',
    parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: [{ context: 'test', integration_id: 15368 }, { context: 'e2e-init-settings' }],
    },
  },
  { type: 'required_linear_history' },
  { type: 'non_fast_forward' },
  { type: 'deletion' },
];

test('completionProblems: the gh-nibfin-style completion of the seed passes, in any rule or context order', () => {
  deepEqual(completionProblems(seedRules(), completed(), ['test'], 'traditional'), []);
  deepEqual(completionProblems(seedRules(), [...completed()].reverse(), ['test'], 'traditional'), []);
});

test('completionProblems names a changed, removed or extra rule, a missing added rule and a dropped seeded context', () => {
  const p = (after: Rule[]) => completionProblems(seedRules(), after, ['test'], 'traditional');
  match(texts(p(withParams(completed(), 'pull_request', { require_code_owner_review: true }))).join(), /^pull_request was .* expected .*only stale-approval dismissal/);
  match(texts(p(completed().filter((r) => r.type !== 'required_linear_history'))).join(), /the seeded rule required_linear_history .* was removed/);
  match(texts(p([...completed(), { type: 'creation' }])).join(), /init added the rule \{"type":"creation"\}/);
  match(texts(p(completed().filter((r) => r.type !== 'deletion'))).join(), /init did not add the missing rule: no deletion rule/);
  match(
    texts(p(withParams(completed(), 'required_status_checks', { required_status_checks: [{ context: 'test' }] }))).join(),
    /lost the seeded \[\{"context":"e2e-init-settings"\}\]/,
  );
  match(texts(p([...completed(), { type: 'deletion' }])).join(), /rule deletion appears 2 times/);
  match(
    texts(p(withParams(completed(), 'required_status_checks', { do_not_enforce_on_create: true }))).join(),
    /parameters other than the checks .* init must leave them unchanged/,
  );
  const strict = p(withParams(completed(), 'required_status_checks', { strict_required_status_checks_policy: true }));
  deepEqual(strict.map((f) => f.rule), ['R5.68']);
  const noTest = p(
    withParams(completed(), 'required_status_checks', { required_status_checks: [{ context: 'e2e-init-settings' }] }),
  );
  equal(noTest.length, 1);
  equal(noTest[0]?.ci, true);
  match(noTest[0]?.text ?? '', /missing the CI job test/);
});

/** gh-nibfin's completion of the seed in the default mode: the seeded required checks as they were. */
const completedDefault = (): Rule[] =>
  withParams(completed(), 'required_status_checks', {
    strict_required_status_checks_policy: true,
    required_status_checks: [{ context: 'e2e-init-settings' }],
  });

test('completionProblems in the default mode keeps the seeded checks, adds none and does not judge strict', () => {
  const p = (after: Rule[], before = seedRules()) => completionProblems(before, after, [], 'default');
  deepEqual(p(completedDefault()), []);
  deepEqual(p(withParams(completedDefault(), 'required_status_checks', { strict_required_status_checks_policy: false })), []);
  const added = p(completed());
  deepEqual(added.map((f) => f.rule), ['R5.76']);
  match(added[0]?.text ?? '', /gained .*the CI job test among them; init adds no required check in the default delivery mode/);
  match(
    texts(p(withParams(completedDefault(), 'required_status_checks', { required_status_checks: [] }))).join(),
    /lost the seeded \[\{"context":"e2e-init-settings"\}\]/,
  );
  match(
    texts(p(withParams(completedDefault(), 'required_status_checks', { do_not_enforce_on_create: true }))).join(),
    /parameters other than the checks/,
  );
  const unseeded = seedRules().filter((r) => r.type !== 'required_status_checks');
  deepEqual(p(completedDefault().filter((r) => r.type !== 'required_status_checks'), unseeded), []);
  match(texts(p(completedDefault(), unseeded)).join(), /^init added the rule .*no required check in the default delivery mode/);
});

const detail = (rules: Rule[], enforcement = 'active') => ({ id: 1, name: 'Nibfin protected default branch', enforcement, rules });
const without = (...types: string[]) => initRules().filter((r) => !types.includes(r.type));

test('provisioningRulesetJudgment expects every R5.76 rule and no required status check', () => {
  deepEqual(provisioningRulesetJudgment([detail(without('required_status_checks'))]), []);
  deepEqual(provisioningRulesetJudgment([detail(without('required_status_checks', 'deletion'))]), [
    { rule: 'R5.76', text: 'no deletion rule (deletion not restricted)' },
  ]);
  const required = provisioningRulesetJudgment([detail(initRules())]);
  deepEqual(required.map((f) => f.rule), ['R5.76']);
  match(required[0]?.text ?? '', /default delivery mode/);
});

test('provisioningRulesetJudgment judges the covering count and enforcement', () => {
  const rules = without('required_status_checks');
  deepEqual(texts(provisioningRulesetJudgment([])), ['0 rulesets cover main, expected exactly one']);
  deepEqual(texts(provisioningRulesetJudgment([detail(rules), { ...detail(rules), id: 2 }])), [
    '2 rulesets cover main, expected exactly one',
  ]);
  deepEqual(texts(provisioningRulesetJudgment([detail(rules, 'evaluate')])), ['its enforcement is "evaluate", expected active']);
  match(CI_HISTORY_NOTE, /deletes \.github\/workflows\/ci\.yml from main and adds it back/);
});

/** gh-nibfin's plan detail lines for the default-branch ruleset (Proposal R5.76). */
const GH_NIBFIN_RULESET = [
  'default branch ruleset "Nibfin protected default branch":',
  '  require a pull request (0 approvals, dismiss stale approvals on push, require conversation resolution)',
  '  require status checks test',
  '  block force pushes',
  '  restrict deletions',
].join('\n');

test("namesRulesetItems: gh-nibfin's wording and variants name every item; output without them misses each", () => {
  deepEqual(namesRulesetItems(GH_NIBFIN_RULESET, RULESET_ITEMS), []);
  deepEqual(
    namesRulesetItems(
      'Pull-request required\nStale reviews dismissed\nConversations must be resolved\nRequired status-check: test\nforce-push blocked\nbranch deletion blocked\n',
      RULESET_ITEMS,
    ),
    [],
  );
  deepEqual(namesRulesetItems('', RULESET_ITEMS), RULESET_ITEMS);
  deepEqual(namesRulesetItems('require status checks\nCI job: test', ['status check']), ['status check']);
  deepEqual(namesRulesetItems('require status checks testing', ['status check']), ['status check']);
  deepEqual(namesRulesetItems(GH_NIBFIN_RULESET.replace('  block force pushes\n', ''), RULESET_ITEMS), ['force push']);
});

const NO_CI = 'no required status checks: no CI job found';

test('the provisioning output-items check asks for no status-check item', () => {
  const unchecked = GH_NIBFIN_RULESET.replace('  require status checks test\n', '');
  deepEqual(namesRulesetItems(unchecked, provisioningRulesetItems()), []);
  deepEqual(namesRulesetItems(unchecked.replace('  block force pushes\n', ''), provisioningRulesetItems()), ['force push']);
  equal(noCiJobLine(`${unchecked}\n  ${NO_CI}`), NO_CI);
  equal(noCiJobLine(GH_NIBFIN_RULESET), undefined);
});

test("namesNoCiJob and namesNoRulesetsPlan: gh-nibfin's wording and variants pass, other lines do not", () => {
  equal(namesNoCiJob('  no required status checks: no CI job found'), true);
  equal(namesNoCiJob('note: no CI job of this repository was found; set the required status checks yourself'), true);
  equal(namesNoCiJob('Could not find a CI job'), true);
  equal(namesNoCiJob(GH_NIBFIN_RULESET), false);
  equal(namesNoCiJob('CI job test found'), false);
  equal(namesNoCiJob('no CI\njob found'), false);
  equal(
    namesNoRulesetsPlan('the plan of this private repository has no rulesets; init creates none and no branch protection'),
    true,
  );
  equal(namesNoRulesetsPlan('rulesets: GitHub answered 403 (upgrade to GitHub Pro)'), true);
  equal(namesNoRulesetsPlan(GH_NIBFIN_RULESET), false);
  equal(namesNoRulesetsPlan('plan:\nno rulesets'), false);
});

test('snapshotProblems compares the restored rulesets with the snapshot field by field, ignoring ids', () => {
  const d = { id: 1, name: 'N', enforcement: 'active', target: 'branch', conditions: { a: 1 }, rules: initRules(), bypass_actors: [] };
  deepEqual(snapshotProblems([d], [{ ...d, id: 9 }]), []);
  deepEqual(snapshotProblems([], []), []);
  match(snapshotProblems([d], []).join(), /read back as \[\], expected init's \[N\]/);
  deepEqual(snapshotProblems([d], [{ ...d, id: 9, bypass_actors: [{ actor_id: 5 }] }]), [
    'ruleset "N" (id 9) reads back bypass_actors [{"actor_id":5}], expected [] as init set it',
  ]);
});

test('wording R5.19: a status hit is not judged when the Issue titles could not be removed', async () => {
  const run = (jsonCode: number) =>
    wording.run(
      context(setup().kit.github, {
        ghNibfin: async (args) => {
          const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
          if (args.at(-1) === '--help') return ok(tree().get(args.slice(0, -1).join(' ')) ?? '');
          if (args.includes('--json')) return { code: jsonCode, stdout: '{}', stderr: '' };
          return ok('#1 the runner pool\n');
        },
        facts: () => ({ commands: [], imageDigest: 'sha256:x', runnerCount: 2, hostBefore: {} }),
      }),
    );
  const unread = await run(1);
  equal(unread.status, 'failed');
  match(unread.reason, /R5\.19: the output of gh nibfin status says .*Issue titles were not removed/);
  equal(unread.failedRules, undefined);
  deepEqual((await run(0)).failedRules, ['R5.19']);
});
