import { deepEqual, equal, match } from 'node:assert/strict';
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
import { checkInitFiles, ownerUse, type ImageTags } from '../../scenarios/management/init-files.ts';
import {
  newEnabledUnits,
  onlineEvidence,
  onlineResult,
  waitRegistrationsOnline,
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
  provisioningRulesetProblems,
  rulesetGaps,
  snapshotProblems,
} from '../../scenarios/management/init-settings.ts';
import type { Rule } from '../../scenarios/management/init-settings.ts';
import {
  newCronEntries,
  newTimerUnits,
  newTimers,
  newVmUnits,
  periodicTriggers,
} from '../../scenarios/management/runner-no-periodic.ts';
import { changedKeys, withoutProvider } from '../../scenarios/management/upgrade.ts';
import { poolLines } from '../../scenarios/management/wording.ts';
import { Check } from '../../scenarios/lib/check.ts';
import { registrations } from '../../scenarios/lib/github.ts';
import type { ProviderRestart } from '../../scenarios/lib/runners.ts';
import { DEADLINE } from '../../scenarios/lib/waits.ts';
import { EXEC, setup } from './kit.ts';

const D = 'sha256:' + 'a'.repeat(64);
const wf = (name: string, extra = '') =>
  `name: Nibfin · ${name}\nrun-name: Nibfin · \${{ inputs.issue }}\non: issues\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: podman run ghcr.io/taco3064/nibfin@${D}\n${extra}`;
const shared = wf('Shared', '  k:\n    runs-on: [self-hosted, nibfin-1]\n');

const WFS = '.github/workflows/';
/** A shared runner shaped like the generated one: a block-scalar expression run-name, no Jobs of its own, a call to nibfin-job.yml. */
const sharedCaller = `name: Nibfin · Shared runner
run-name: >-
  \${{ inputs.issue != ''
  && format('Nibfin · {0}#{1} · {2}', inputs.repo, inputs.issue, inputs.stage)
  || format('Nibfin · {0}@{1} · route', inputs.repo, inputs.ref) }}

on:
  workflow_dispatch:
    inputs:
      issue:
        type: string
jobs:
  job:
    uses: ./.github/workflows/nibfin-job.yml
    with:
      issue: \${{ inputs.issue }}
`;
/** A reusable job shaped like the generated one: the bare name only to find older images, the pinned one to run. */
const job = (o: { run?: string; env?: string; runsOn?: string; on?: string } = {}) => `name: Nibfin · Job
on:
${o.on ?? '  workflow_call:\n    inputs:\n      assignee:\n        type: string\n'}env:
${o.env ?? `  IMAGE: ghcr.io/taco3064/nibfin\n  IMAGE_REF: ghcr.io/taco3064/nibfin@${D}\n`}jobs:
  route:
    runs-on: ubuntu-24.04
    steps:
      - run: podman pull "$IMAGE_REF"
  stage:
    runs-on: ${o.runsOn ?? '[self-hosted, "nibfin-${{ inputs.assignee }}"]'}
    steps:
      - run: |
          podman images | while read -r id repository; do [ "$repository" != "$IMAGE" ] || echo "$id"; done
          podman run --rm \\
            --label x \\
            ${o.run ?? '"$IMAGE_REF"'} nibfin run
`;
const request =
  'name: Nibfin · Runner request\nrun-name: Nibfin · ${{ github.event.issue.number }} · runner request\non:\n  issues:\n    types: [opened]\njobs:\n  r:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n';
/** The problems of an execution init PR: the four R5.3 files, with some replaced or added (`over`) or left out (`drop`). */
const execProblems = (over: Record<string, string> = {}, drop: string[] = []) => {
  const files = Object.entries({
    'nibfin-issue.yml': wf('Issue'),
    'nibfin-shared-runner.yml': sharedCaller,
    'nibfin-job.yml': job(),
    'nibfin-runner-request.yml': request,
    ...over,
  })
    .filter(([name]) => !drop.includes(name))
    .map(([name, text]) => ({ path: name.includes('/') ? name : WFS + name, text }));
  const c = new Check();
  checkInitFiles(c, 'o/exec', 'execution', files, D);
  return c.problems.join('\n');
};

test('init files: the four R5.3 execution files with a reusable nibfin-job.yml, and the peer set, pass', () => {
  equal(execProblems(), '');
  const c = new Check();
  checkInitFiles(c, 'o/peer', 'peer', [{ path: WFS + 'nibfin-issue.yml', text: wf('Issue') }], D);
  deepEqual(c.problems, []);
  // A shared runner with a nibfin- Job of its own still passes.
  equal(execProblems({ 'nibfin-shared-runner.yml': shared }), '');
});

test('init files: extra and missing files, Owner calls, other digests and bad names are each reported', () => {
  const all = execProblems({
    'nibfin-issue.yml': wf('Issue', '      - uses: taco3064/nibfin-core/.github/workflows/x.yml@main\n'),
    'nibfin-job.yml': job({ run: `ghcr.io/taco3064/nibfin@sha256:${'b'.repeat(64)}` }),
    'nibfin-runner-request.yml': 'name: Runner request\non: issues\n',
    'nibfin-extra.yml': wf('Extra'),
    'nibfin-wake.yml': wf('Wake'),
    '.github/producer-pins.json': '{}',
  });
  match(
    all,
    /R5.3: o\/exec init PR adds .github\/workflows\/nibfin-extra.yml, which is not in the execution set \(nibfin-issue.yml, nibfin-shared-runner.yml, nibfin-job.yml, nibfin-runner-request.yml\)/,
  );
  match(all, /R5.4: o\/exec init PR adds .github\/workflows\/nibfin-wake.yml/);
  match(all, /R5.4: o\/exec init PR adds .github\/producer-pins.json/);
  equal(/adds .github\/workflows\/nibfin-(job|runner-request).yml/.test(all), false);
  match(all, /R5.5: o\/exec: .github\/producer-pins.json is not named/);
  match(all, /R5.5: o\/exec: .github\/workflows\/nibfin-runner-request.yml name is "Runner request"/);
  match(all, /R5.5: o\/exec: .github\/workflows\/nibfin-runner-request.yml run-name is null/);
  match(all, /R5.7: o\/exec: .github\/workflows\/nibfin-issue.yml uses taco3064\/nibfin-core/);
  match(
    all,
    /R5.7: .*nibfin-job.yml references ghcr.io\/taco3064\/nibfin@sha256:b+, expected ghcr.io\/taco3064\/nibfin@sha256:a+/,
  );
  match(
    execProblems({}, ['nibfin-runner-request.yml']),
    /R5.3: o\/exec init PR lacks .github\/workflows\/nibfin-runner-request.yml/,
  );
  const peer = new Check();
  checkInitFiles(
    peer,
    'o/peer',
    'peer',
    [
      { path: WFS + 'nibfin-issue.yml', text: wf('Issue') },
      { path: WFS + 'nibfin-shared-runner.yml', text: shared },
    ],
    D,
  );
  match(peer.problems.join('\n'), /R5.37: o\/peer init PR has nibfin-shared-runner.yml, so it is not the peer version/);
});

test('init files: only the SHA-pinned nibfin-core Action whose commit tag is the pinned image passes R5.7', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const other = 'sha256:' + 'c'.repeat(64);
  const run = (use: string, tags: ImageTags = new Map([[sha, { digest: D }]])) => {
    const c = new Check();
    checkInitFiles(
      c,
      'o/peer',
      'peer',
      [{ path: WFS + 'nibfin-issue.yml', text: wf('Issue', `      - uses: ${use}\n`) }],
      D,
      tags,
    );
    return c.problems.join('\n');
  };
  equal(run(`taco3064/nibfin-core@${sha}`), '');
  equal(run(`taco3064/nibfin-core/actions/handoff@${sha}`), '');
  for (const ref of ['main', 'v1', sha.slice(0, 7)]) {
    match(
      run(`taco3064/nibfin-core@${ref}`),
      new RegExp(
        `R5.7: o/peer: .github/workflows/nibfin-issue.yml uses taco3064/nibfin-core@${ref}, pinned to ${ref}, not a full 40-character commit SHA`,
      ),
    );
  }
  match(
    run(`taco3064/nibfin-core/.github/workflows/x.yml@${sha}`),
    /R5.7: .*uses taco3064\/nibfin-core\/.github\/workflows\/x.yml@0123\w+, a reusable workflow of nibfin-core, which R5.7 does not allow/,
  );
  match(
    run(`taco3064/other-repo@${sha}`),
    /R5.7: .*uses taco3064\/other-repo@0123\w+, a workflow or action of another Owner repository; R5.7 allows only the taco3064\/nibfin-core Action/,
  );
  match(run(`taco3064/nibfin-core-x@${sha}`), /another Owner repository/);
  const none = new RegExp(
    `R5.7: .*nibfin-issue.yml uses taco3064/nibfin-core@${sha}, whose image tag ghcr.io/taco3064/nibfin:${sha} has no digest \\(none\\), expected sha256:a+`,
  );
  match(run(`taco3064/nibfin-core@${sha}`, new Map()), none);
  match(run(`taco3064/nibfin-core@${sha}`, new Map([[sha, {}]])), none);
  match(
    run(`taco3064/nibfin-core@${sha}`, new Map([[sha, { digest: other }]])),
    new RegExp(`whose image tag ghcr.io/taco3064/nibfin:${sha} is sha256:c+, expected sha256:a+`),
  );
  const failed = run(
    `taco3064/nibfin-core@${sha}`,
    new Map([[sha, { error: `GHCR HEAD taco3064/nibfin:${sha} returned 500` }]]),
  );
  match(
    failed,
    new RegExp(
      `uses taco3064/nibfin-core@${sha}, but ghcr.io/taco3064/nibfin:${sha} could not be read: GHCR HEAD taco3064/nibfin:${sha} returned 500`,
    ),
  );
  equal(/no digest|expected sha256/.test(failed), false);
  // Other Owner forms keep today's reason, and the github.com/taco3064/ text check still reports.
  match(run('docker://ghcr.io/taco3064/x'), /uses docker:\/\/ghcr.io\/taco3064\/x, a workflow or action of the Owner/);
  match(
    run(`taco3064/nibfin-core@${sha} # https://github.com/taco3064/nibfin-core`),
    /nibfin-issue.yml refers to a github.com\/taco3064\/ repository/,
  );
});

test('init files: ownerUse leaves non-Owner values to the other checks and matches the Owner case-insensitively', () => {
  equal(ownerUse('actions/checkout@v4'), undefined);
  equal(ownerUse('./.github/workflows/nibfin-job.yml'), undefined);
  deepEqual(ownerUse('TACO3064/Nibfin-Core@' + 'f'.repeat(40)), { sha: 'f'.repeat(40) });
  equal(execProblems(), '');
});

test('init files: a reusable nibfin-job.yml that runs an unpinned image fails R5.7', () => {
  match(
    execProblems({ 'nibfin-job.yml': job({ run: '"$IMAGE"' }) }),
    /R5.7: o\/exec: .github\/workflows\/nibfin-job.yml references ghcr.io\/taco3064\/nibfin run without a digest, expected/,
  );
  match(
    execProblems({ 'nibfin-job.yml': job({ run: 'ghcr.io/taco3064/nibfin:latest' }) }),
    /R5.7: .*nibfin-job.yml references ghcr.io\/taco3064\/nibfin:latest, expected/,
  );
  match(
    execProblems({ 'nibfin-job.yml': job({ env: '  IMAGE: ghcr.io/taco3064/nibfin\n', run: '"$IMAGE:main"' }) }),
    /R5.7: .*nibfin-job.yml references ghcr.io\/taco3064\/nibfin with no expected digest in the file or its caller/,
  );
});

test('init files: a shared runner and the job it calls with no nibfin- runs-on label fail R5.7', () => {
  match(
    execProblems({ 'nibfin-job.yml': job({ runsOn: 'ubuntu-24.04' }) }),
    /R5.7: o\/exec: no runs-on in nibfin-shared-runner.yml or the local workflows it calls \(nibfin-job.yml\) uses a nibfin- label \(ubuntu-24.04 \| ubuntu-24.04\)/,
  );
});

test('init files: only a workflow-call-only file may leave out its run-name (R5.5)', () => {
  equal(execProblems({ 'nibfin-job.yml': job() }), '');
  match(
    execProblems({ 'nibfin-job.yml': job({ on: '  workflow_call:\n  issues:\n    types: [opened]\n' }) }),
    /R5.5: o\/exec: .github\/workflows\/nibfin-job.yml run-name is null, expected to start with "Nibfin"/,
  );
  match(
    execProblems({
      'nibfin-issue.yml': wf('Issue').replace(
        /run-name: .*\n/,
        "run-name: ${{ github.event.issue && format('Nibfin · {0}', 1) || 'Other' }}\n",
      ),
    }),
    /R5.5: .*nibfin-issue.yml run-name is .*, expected to start with "Nibfin"/,
  );
});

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

test('upgrade helpers: the provider line is dropped alone; settings changes name keys only', () => {
  equal(withoutProvider('NIBFIN_PROVIDER=claude\nNIBFIN_MODEL=x\n'), 'NIBFIN_MODEL=x\n');
  deepEqual(changedKeys({ env: { T: 's1' }, a: 1 }, { env: { T: 's2' }, a: 1, b: 2 }), ['b', 'env']);
  deepEqual(changedKeys(undefined, undefined), []);
});

test('wording: Pool as a whole word, any case', () => {
  deepEqual(poolLines('Add Runners\nmanage the Pool\npools of runners\nspool file\n'), [
    'manage the Pool',
    'pools of runners',
  ]);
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

test('newVmUnits: the units runner add added in the VM; none is the positive-control failure', () => {
  deepEqual(newVmUnits([u('a.service')], [u('a.service'), u('nibfin-runner-1.service')]), ['nibfin-runner-1.service']);
  deepEqual(newVmUnits([u('a.service')], [u('a.service')]), []);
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

/** A kit over two Runners whose clock starts at `start` and whose `nibfin`/`observed-job` facts carry the given restarts. */
function onlineHost(o: { start: string; nibfin?: ProviderRestart; observed?: ProviderRestart; windows?: boolean }) {
  const h = setup({
    runners: 2,
    respond: (argv) =>
      o.windows && argv.join(' ') === 'podman machine inspect'
        ? { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) }
        : undefined,
  });
  let clock = Date.parse(o.start);
  h.kit.now = () => clock;
  h.kit.sleep = async (ms) => {
    clock += ms;
  };
  if (o.windows) h.kit.platform = 'windows';
  const facts = h.kit.facts;
  h.kit.facts = (id) =>
    id === 'nibfin'
      ? { ...facts(id), ...(o.nibfin ? { providerRestart: o.nibfin } : {}) }
      : id === 'observed-job' && o.observed
        ? { repo: EXEC, provider: 'claude', providerRestart: o.observed }
        : facts(id);
  const r = (n: number) => h.repo(EXEC).runners[n - 1] as { name: string; status: string };
  return { h, r };
}

const restartAt = (restartedAt: string, settledAt: string): ProviderRestart => ({
  provider: 'scripted',
  slots: ['claude-1', 'claude-2'],
  restartedAt,
  settledAt,
});

/** The R5.26 online check as runner-add-setup runs it, over the kit's registrations. */
async function r526(h: ReturnType<typeof setup>) {
  const first = await registrations(h.kit.github, EXEC);
  const wait = await waitRegistrationsOnline(
    h.kit,
    EXEC,
    first.map((r) => r.name),
    first,
    DEADLINE.runnerOnline,
  );
  return onlineResult(wait, (slots) => onlineEvidence(h.kit, slots));
}

test('R5.26 online: a registration that comes online within the bound passes, with its offline reads noted', async () => {
  const { h, r } = onlineHost({ start: '2026-11-30T03:04:57Z' });
  r(1).status = 'offline';
  let sleeps = 0;
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    if (++sleeps === 2) r(1).status = 'online';
    await sleep(ms);
  };
  const out = await r526(h);
  deepEqual(out, {
    problems: [],
    note: 'offline reads before online: myhost-1a2b3c4d-claude-1 03:04:57Z offline, 03:05:07Z offline',
  });
  // Every registration online at once: no re-read and no note.
  const ok = onlineHost({ start: '2026-11-30T03:04:57Z' });
  deepEqual(await r526(ok.h), { problems: [] });
});

test('R5.26 online: a registration still offline at the bound names the host, its unit, its history and the nibfin step restart', async () => {
  const { h, r } = onlineHost({
    start: '2026-11-30T03:04:57Z',
    nibfin: restartAt('2026-11-30T03:00:16.000Z', '2026-11-30T03:03:55.000Z'),
  });
  r(1).status = 'offline';
  let sleeps = 0;
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    if (++sleeps === 1) r(2).status = 'offline';
    await sleep(ms);
  };
  const { problems, note } = await r526(h);
  equal(note, undefined);
  equal(problems.length, 2);
  const [one, two] = problems;
  equal(
    one,
    [
      'registration myhost-1a2b3c4d-claude-1 is offline after 300 s, expected online',
      `status history 03:04:57Z offline, ${Array.from({ length: 30 }, (_, i) => `${new Date(Date.parse('2026-11-30T03:05:07Z') + i * 10_000).toISOString().slice(11, 19)}Z offline`).join(', ')}`,
      'last read online not since the check started at 2026-11-30T03:04:57.000Z',
      'Runners run on this Linux host (no VM)',
      'unit nibfin-runner-claude-1.service active/running, NRestarts=0, active since Mon 2026-11-30 03:00:20 UTC',
      'the nibfin step last restarted claude-1, claude-2 (to scripted) at 2026-11-30T03:00:16.000Z and they settled at 2026-11-30T03:03:55.000Z, 62 s before the first offline read',
    ].join('; '),
  );
  match(
    two ?? '',
    /^registration myhost-1a2b3c4d-claude-2 is offline after 300 s, expected online; status history 03:04:57Z online, 03:05:07Z offline, .*; last read online 2026-11-30T03:04:57\.000Z; Runners run on this Linux host \(no VM\); unit nibfin-runner-claude-2\.service active\/running, .*, 72 s before the first offline read$/,
  );
  // Only the offline Runners' units are read, after the wait.
  const shows = h.calls.filter((c) => c.argv[2] === 'show').map((c) => c.argv.at(-1));
  deepEqual(shows, ['nibfin-runner-claude-1.service', 'nibfin-runner-claude-2.service']);
});

test("R5.26 online: the failure names observed-job's later restart, or that none was recorded, and the VM on Windows", async () => {
  const both = onlineHost({
    start: '2026-11-30T03:04:57Z',
    nibfin: restartAt('2026-11-30T02:40:00.000Z', '2026-11-30T02:40:20.000Z'),
    observed: restartAt('2026-11-30T03:00:16.000Z', '2026-11-30T03:03:55.000Z'),
    windows: true,
  });
  both.r(1).status = 'offline';
  const [p] = (await r526(both.h)).problems;
  match(
    p ?? '',
    /; podman machine podman-machine-default is running; unit nibfin-runner-claude-1\.service active\/running, NRestarts=0, active since Mon 2026-11-30 03:00:20 UTC; the observed-job step last restarted claude-1, claude-2 \(to scripted\) at 2026-11-30T03:00:16\.000Z and they settled at 2026-11-30T03:03:55\.000Z, 62 s before the first offline read$/,
  );
  equal(/nibfin step/.test(p ?? ''), false);

  const none = onlineHost({ start: '2026-11-30T03:04:57Z' });
  none.r(2).status = 'offline';
  const [q] = (await r526(none.h)).problems;
  match(q ?? '', /^registration myhost-1a2b3c4d-claude-2 is offline after 300 s, .*; no harness provider restart was recorded before this check$/);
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
  deepEqual(rulesetGaps(initRules(), ['test'], true), []);
  const unlisted = initRules().map((r) =>
    r.type === 'pull_request' ? { ...r, parameters: { ...r.parameters, allowed_merge_methods: undefined } } : r,
  );
  deepEqual(rulesetGaps(JSON.parse(JSON.stringify(unlisted)) as Rule[], ['test'], true), []);
});

test('rulesetGaps names each missing rule or setting, a limited merge-method list, strict true and a missing test', () => {
  for (const type of ['pull_request', 'required_status_checks', 'non_fast_forward', 'deletion']) {
    const gaps = rulesetGaps(
      initRules().filter((r) => r.type !== type),
      ['test'],
    );
    equal(gaps.length, 1, type);
    match(gaps[0]?.text ?? '', new RegExp(`no ${type} rule`), type);
  }
  const one = (rules: Rule[], created = true) => texts(rulesetGaps(rules, ['test'], created));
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
  const noTest = rulesetGaps(withParams(initRules(), 'required_status_checks', { required_status_checks: [{ context: 'lint' }] }), ['test']);
  equal(noTest.length, 1);
  match(noTest[0]?.text ?? '', /requires \[lint\], missing the CI job test/);
  equal(noTest[0]?.ci, true);
  equal(rulesetGaps(initRules().filter((r) => r.type !== 'required_status_checks'), ['test'])[0]?.ci, true);
  equal(rulesetGaps(initRules().filter((r) => r.type !== 'deletion'), ['test'])[0]?.ci, undefined);
});

test("rulesetGaps with 'none': no required check passes; a present one is named under R5.77", () => {
  const without = initRules().filter((r) => r.type !== 'required_status_checks');
  deepEqual(rulesetGaps(without, 'none', true), []);
  deepEqual(rulesetGaps(withParams(initRules(), 'required_status_checks', { required_status_checks: [] }), 'none', true), []);
  const present = rulesetGaps(initRules(), 'none', true);
  deepEqual(present.map((f) => f.rule), ['R5.77']);
  match(present[0]?.text ?? '', /requires \[test\], expected no required status check/);
  match(texts(rulesetGaps(without.filter((r) => r.type !== 'non_fast_forward'), 'none')).join(), /no non_fast_forward rule/);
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
  deepEqual(completionProblems(seedRules(), completed(), ['test']), []);
  deepEqual(completionProblems(seedRules(), [...completed()].reverse(), ['test']), []);
});

test('completionProblems names a changed, removed or extra rule, a missing added rule and a dropped seeded context', () => {
  const p = (after: Rule[]) => completionProblems(seedRules(), after, ['test']);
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

test('provisioningRulesetProblems adds the CI history note only when the gaps concern the CI job or init found none', () => {
  const detail = (rules: Rule[], enforcement = 'active') => ({ id: 1, name: 'Nibfin protected default branch', enforcement, rules });
  deepEqual(provisioningRulesetProblems([detail(initRules())], ''), []);
  const noTest = provisioningRulesetProblems([detail(initRules().filter((r) => r.type !== 'required_status_checks'))], '');
  equal(noTest.at(-1), CI_HISTORY_NOTE);
  equal(noTest.length, 2);
  const lint = provisioningRulesetProblems(
    [detail(withParams(initRules(), 'required_status_checks', { required_status_checks: [{ context: 'lint' }] }))],
    '',
  );
  equal(lint.at(-1), CI_HISTORY_NOTE);
  const other = provisioningRulesetProblems([detail(initRules().filter((r) => r.type !== 'deletion'))], '');
  deepEqual(other, ['no deletion rule (deletion not restricted)']);
  const mixed = provisioningRulesetProblems(
    [detail(initRules().filter((r) => r.type !== 'deletion' && r.type !== 'required_status_checks'))],
    '',
  );
  equal(mixed.includes(CI_HISTORY_NOTE), false);
  const said = provisioningRulesetProblems(
    [detail(initRules().filter((r) => r.type !== 'required_status_checks' && r.type !== 'deletion'))],
    'no required status checks: no CI job found',
  );
  equal(said.at(-1), CI_HISTORY_NOTE);
  deepEqual(provisioningRulesetProblems([], ''), ['0 rulesets cover main, expected exactly one']);
  deepEqual(provisioningRulesetProblems([detail(initRules()), { ...detail(initRules()), id: 2 }], '').length, 1);
  deepEqual(provisioningRulesetProblems([detail(initRules(), 'evaluate')], ''), [
    'its enforcement is "evaluate", expected active',
  ]);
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
