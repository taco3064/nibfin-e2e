import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { schemaHasField } from '../../scenarios/lib/schema.ts';
import type { LiveMissReads } from '../../scenarios/dashboard/checks.ts';
import {
  ALREADY_LOGGED_IN,
  CONFIRM,
  LOGIN_START,
  noRelayedUrlObserved,
  classifyUpdateMarker,
  commandInputs,
  commandSchemaFrom,
  countNear,
  clockMinutes,
  clockSeconds,
  clockValues,
  dateFormat,
  dateTexts,
  deployProblems,
  fieldProblems,
  fieldsFromAriaSnapshot,
  hasCount,
  intervalMatches,
  liveLeaks,
  localeProblems,
  parseJobStarts,
  parseSessionUrl,
  expectedLights,
  LIGHT_LOADING,
  lightProblem,
  afterManualRefresh,
  issueNotListed,
  liveMissDiagnosis,
  manualPauseMissed,
  pauseAfterManualRefresh,
  pauseAppeared,
  pauseMarkers,
  pausePreconditionProblem,
  pauseResumePreconditions,
  describePauseView,
  quietProblems,
  READ_SKEW_SECONDS,
  sameDateFormat,
  redact,
  sessionFrom,
  shiftedBy,
  snapshotOpenIssues,
  snapshotRepos,
  startsInWindow,
  workflowTriggers,
  TOKEN_PATTERN,
  updateMarkerState,
} from '../../scenarios/dashboard/checks.ts';

test('the session URL needs the proof only in the fragment, and reasons never carry it', () => {
  const s = parseSessionUrl('Dashboard at http://127.0.0.1:43210/#proof=abc123 (Ctrl-C to stop)');
  deepEqual(s, {
    sessionUrl: 'http://127.0.0.1:43210/#proof=abc123',
    origin: 'http://127.0.0.1:43210',
    port: 43210,
    proof: 'abc123',
  });
  equal(parseSessionUrl('http://127.0.0.1:1/?proof=abc'), undefined);
  equal(parseSessionUrl('http://127.0.0.1:1/abc#proof=abc'), undefined);
  equal(parseSessionUrl('http://127.0.0.1:1/'), undefined);
  equal(
    redact('go to http://127.0.0.1:1/#proof=abc123 now; session s3cr3t', ['s3cr3t']),
    'go to http://127.0.0.1:1/#proof=<redacted> now; session <redacted>',
  );
});

test('local Job starts come from podman events of the Nibfin image; the window check counts only starts inside it', () => {
  const out = [
    JSON.stringify({
      Status: 'start',
      Type: 'container',
      Image: 'ghcr.io/taco3064/nibfin@sha256:aa',
      Name: 'job1',
      timeNano: 2_000_000_000,
    }),
    JSON.stringify({
      Status: 'start',
      Type: 'container',
      Image: 'docker.io/library/busybox',
      Name: 'helper',
      timeNano: 2_500_000_000,
    }),
    JSON.stringify({
      Status: 'died',
      Type: 'container',
      Image: 'ghcr.io/taco3064/nibfin@sha256:aa',
      Name: 'job1',
      timeNano: 3_000_000_000,
    }),
    'not json',
    JSON.stringify({
      Status: 'start',
      Type: 'container',
      Image: 'ghcr.io/taco3064/nibfin@sha256:aa',
      Name: 'job2',
      time: 9,
    }),
  ].join('\n');
  const starts = parseJobStarts(out);
  deepEqual(
    starts.map((s) => [s.name, s.at]),
    [
      ['job1', 2000],
      ['job2', 9000],
    ],
  );
  deepEqual(
    startsInWindow(starts, 1000, 5000).map((s) => s.name),
    ['job1'],
  );
  deepEqual(startsInWindow(starts, 3000, 5000), []);
});

test('quiet sandboxes: unpaused non-fixture stage Issues, open PRs, active runs and Nibfin containers are named', () => {
  const base = { containers: [], issues: [], pulls: [], runs: [], fixtures: ['[e2e #298] Dashboard fixture E'] };
  deepEqual(quietProblems(base), []);
  deepEqual(
    quietProblems({
      ...base,
      containers: [
        { image: 'ghcr.io/taco3064/nibfin@sha256:aa', name: 'j' },
        { image: 'busybox', name: 'b' },
      ],
      issues: [
        {
          repo: 'o/x',
          issues: [
            { number: 1, title: 'work', labels: ['scope'] },
            { number: 2, title: 'held', labels: ['scope', 'pause'] },
            { number: 3, title: 'waiting', labels: ['request', 'pending'] },
            { number: 4, title: 'plain', labels: ['bug'] },
            { number: 5, title: '[e2e #298] Dashboard fixture E', labels: ['scope'] },
            { number: 6, title: 'asked', labels: ['request'] },
          ],
        },
      ],
      pulls: [7],
      runs: [{ id: 8, name: 'Nibfin · route', status: 'in_progress' }],
    }),
    [
      'Nibfin container j is running',
      'o/x#1 is open with scope and neither pause nor pending',
      'o/x#6 is open with request and neither pause nor pending',
      'pull request #7 is open',
      'workflow run 8 (Nibfin · route) is in_progress',
    ],
  );
});

test('command inputs keep only those with a param; dialog fields are compared by name, required flag and values', () => {
  const schema = commandInputs({
    commands: [
      {
        name: 'runner add',
        flags: [
          { name: 'count', param: 'count', required: false },
          { name: 'yes', param: '' },
        ],
        args: [{ name: 'provider', param: 'provider', required: true, values: ['claude', 'codex'] }],
      },
    ],
  });
  deepEqual(schema.get('runner add'), [
    { name: 'count', required: false, values: [] },
    { name: 'provider', required: true, values: ['claude', 'codex'] },
  ]);
  const fields = fieldsFromAriaSnapshot(
    '- dialog "Runner add":\n  - combobox "Provider":\n    - option "claude" [selected]\n    - option "codex"\n  - spinbutton "Count"\n  - button "Preview"',
  );
  deepEqual(fields, [
    { role: 'combobox', name: 'Provider', options: ['claude', 'codex'] },
    { role: 'spinbutton', name: 'Count' },
  ]);
  // The required flag comes from the element, as dialogFields reads it.
  deepEqual(
    fieldProblems(
      'runner add',
      schema.get('runner add') ?? [],
      fields.map((f) => ({ ...f, required: f.name === 'Provider' })),
    ),
    [],
  );
  deepEqual(
    fieldProblems(
      'runner add',
      schema.get('runner add') ?? [],
      fields.map((f) => ({ ...f, required: true })),
    ),
    ['runner add: field Count is marked required, the schema says optional'],
  );
  const noChoice = fieldsFromAriaSnapshot('- combobox "Provider"\n- spinbutton "Count"').map((f) => ({
    ...f,
    required: f.name === 'Provider',
  }));
  deepEqual(fieldProblems('runner add', schema.get('runner add') ?? [], noChoice), [
    'runner add: field Provider offers no choice of claude, codex',
  ]);
  deepEqual(
    fieldsFromAriaSnapshot(
      '- radiogroup "Provider":\n  - radio "claude"\n  - radio "codex"\n- checkbox "Delete login"',
    ),
    [
      { role: 'radiogroup', name: 'Provider', options: ['claude', 'codex'] },
      { role: 'checkbox', name: 'Delete login' },
    ],
  );
  deepEqual(
    fieldProblems('runner add', schema.get('runner add') ?? [], [
      { role: 'textbox', name: 'Count' },
      { role: 'textbox', name: 'Model' },
    ]),
    ['runner add: no field for input provider', 'runner add: field Model is not in the parameter schema'],
  );
  deepEqual(
    fieldProblems(
      'x',
      [{ name: 'provider', required: true, values: ['claude', 'codex'] }],
      [{ role: 'combobox', name: 'Provider', required: false, options: ['Claude'] }],
    ),
    ['x: field Provider is not marked required', 'x: field Provider does not offer codex'],
  );
});

test('a required mark in a dialog field name counts as marked required and plays no part in matching', () => {
  const inputs = [
    { name: 'provider', required: true, values: ['claude', 'codex'] },
    { name: 'count', required: false, values: [] },
  ];
  const marked = fieldsFromAriaSnapshot(
    '- dialog "Runner add":\n  - radiogroup "provider <provider> (required)":\n    - radio "claude"\n    - radio "codex"\n  - spinbutton "count <count>"',
  );
  deepEqual(marked, [
    { role: 'radiogroup', name: 'provider <provider> (required)', options: ['claude', 'codex'] },
    { role: 'spinbutton', name: 'count <count>' },
  ]);
  // The element carries neither `required` nor `aria-required`; the mark in the name shows it.
  deepEqual(
    fieldProblems(
      'runner add',
      inputs,
      marked.map((f) => ({ ...f, required: false })),
    ),
    [],
  );
  // The mark on an optional input is still reported, naming the field as shown.
  deepEqual(
    fieldProblems('runner add', inputs, [
      { role: 'radiogroup', name: 'provider <provider> (required)', required: false, options: ['claude', 'codex'] },
      { role: 'spinbutton', name: 'count <count> ( Required )', required: false },
    ]),
    ['runner add: field count <count> ( Required ) is marked required, the schema says optional'],
  );
  // A required input whose field shows neither the mark nor an attribute is still reported.
  deepEqual(
    fieldProblems('runner add', inputs, [
      { role: 'radiogroup', name: 'provider <provider>', required: false, options: ['claude', 'codex'] },
      { role: 'spinbutton', name: 'count <count>', required: false },
    ]),
    ['runner add: field provider <provider> is not marked required'],
  );
  // The mark cannot pair a field with an input whose name is part of "required".
  deepEqual(
    fieldProblems(
      'x',
      [{ name: 'quire', required: true, values: [] }],
      [{ role: 'textbox', name: 'model (required)', required: false }],
    ),
    ['x: no field for input quire', 'x: field model (required) is not in the parameter schema'],
  );
});

test('Live checks find runner names, host-name keys and token patterns, and ignore empty values', () => {
  equal(
    liveLeaks({ result: { repos: [{ runners: [{ state: 'busy' }] }], hostname: '' } }, ['laptop-runner-1']).length,
    0,
  );
  deepEqual(
    liveLeaks({ result: { runners: [{ name: 'r1' }], machine: 'm' }, note: 'laptop-runner-1 is busy' }, [
      'laptop-runner-1',
    ]),
    ['Runner name laptop-runner-1 appears', 'a runner entry has name', 'key machine has a value'],
  );
  ok(TOKEN_PATTERN.test('x ghp_' + 'a'.repeat(36)));
  ok(TOKEN_PATTERN.test('github_pat_' + 'b'.repeat(40)));
  equal(TOKEN_PATTERN.test('ghost_writer'), false);
});

test('snapshot repositories and open Issue numbers are read from the message', () => {
  const snap = {
    type: 'snapshot',
    result: {
      repos: [
        {
          repo: 'taco3064/gh-nibfin',
          issues: [{ number: 3, state: 'OPEN' }, { number: 1 }, { number: 9, state: 'closed' }],
        },
        { repo: 'taco3064/nibfin-core', issues: [] },
      ],
    },
  };
  deepEqual(snapshotRepos(snap), ['gh-nibfin', 'nibfin-core']);
  deepEqual(Object.fromEntries(snapshotOpenIssues(snap, ['gh-nibfin', 'nibfin-core'])), {
    'gh-nibfin': [1, 3],
    'nibfin-core': [],
  });
  const keyed = { result: { repos: { 'nibfin-e2e': { issues: [{ number: 5 }] } } } };
  deepEqual(snapshotRepos(keyed), ['nibfin-e2e']);
  deepEqual(Object.fromEntries(snapshotOpenIssues(keyed, ['nibfin-e2e'])), { 'nibfin-e2e': [5] });
});

test('host-prefixed repository ids are read as repository names and agree with the open Issue reading', () => {
  const names = ['gh-nibfin', 'nibfin-core', 'nibfin-e2e'];
  const snap = {
    type: 'snapshot',
    result: { repos: names.map((n, i) => ({ repo: `github.com/taco3064/${n}`, issues: [{ number: i + 1 }] })) },
  };
  deepEqual(snapshotRepos(snap), names);
  deepEqual([...snapshotOpenIssues(snap, names).keys()].sort(), snapshotRepos(snap));
  const keyed = { result: { repos: { 'github.com/taco3064/nibfin-e2e': { issues: [{ number: 5 }] } } } };
  deepEqual(snapshotRepos(keyed), ['nibfin-e2e']);
  deepEqual([...snapshotOpenIssues(keyed, ['nibfin-e2e']).keys()].sort(), snapshotRepos(keyed));
  const odd = {
    result: {
      repos: [
        { repo: '' },
        { repo: 'github.com/taco3064/nibfin core' },
        { repo: 'github.com/taco3064/' },
        { repo: 'github.com/taco3064/gh-nibfin' },
      ],
    },
  };
  deepEqual(snapshotRepos(odd), ['gh-nibfin']);
  deepEqual(snapshotRepos({ result: { repos: { '': {}, 'a b': {}, 'github.com/': {} } } }), []);
});

test('cross-repository blockedBy, runs and runners objects never bind a repository or add open Issue numbers', () => {
  const names = ['nibfin-core', 'gh-nibfin', 'nibfin-e2e'];
  const core = {
    number: 851,
    title: 'core work',
    blockedBy: [
      { repo: 'taco3064/nibfin-e2e', number: 1110, title: 'e2e', state: 'OPEN', url: 'u' },
      { repo: 'taco3064/gh-nibfin', number: 558, title: 'cli', state: 'OPEN', url: 'u' },
    ],
    runs: [{ repo: 'taco3064/nibfin-core', id: 1, issues: [{ number: 999 }] }],
  };
  const snap = {
    event: 'snapshot',
    result: {
      repos: [
        { repo: 'github.com/taco3064/nibfin-core', issues: [core, { number: 852, state: 'closed' }] },
        { repo: 'github.com/taco3064/gh-nibfin', issues: [{ number: 557 }, { number: 558 }] },
        { repo: 'github.com/taco3064/nibfin-e2e', issues: [{ number: 1108 }, { number: 1110 }] },
      ],
      runners: [{ job: { repo: 'taco3064/nibfin-e2e', issues: [{ number: 7 }] } }],
    },
  };
  deepEqual(Object.fromEntries(snapshotOpenIssues(snap, names)), {
    'nibfin-core': [851],
    'gh-nibfin': [557, 558],
    'nibfin-e2e': [1108, 1110],
  });
  deepEqual(snapshotRepos(snap), [...names].sort());
  const keyed = {
    result: {
      repos: {
        'nibfin-core': { issues: [core] },
        'taco3064/gh-nibfin': { issues: [{ number: 560 }] },
        'github.com/taco3064/nibfin-e2e': { issues: [] },
      },
    },
  };
  deepEqual(Object.fromEntries(snapshotOpenIssues(keyed, names)), {
    'nibfin-core': [851],
    'gh-nibfin': [560],
    'nibfin-e2e': [],
  });
  const runnersOnly = { result: { runners: [{ repo: 'taco3064/gh-nibfin', issues: [{ number: 1 }] }] } };
  deepEqual(Object.fromEntries(snapshotOpenIssues(runnersOnly, names)), {});
  deepEqual(snapshotRepos(runnersOnly), []);
});

test('deploy triggers: push among several passes; manual runs beside a push run pass; a sha with only manual runs fails', () => {
  const yaml =
    'name: Website\non:\n  push:\n    branches: [main]\n    paths:\n      - dashboard/**\n  workflow_dispatch:\njobs:\n  x: {}\n';
  deepEqual(workflowTriggers(yaml), { events: ['push', 'workflow_dispatch'], pushBranches: ['main'] });
  deepEqual(workflowTriggers('on: [push, workflow_dispatch]\n'), { events: ['push', 'workflow_dispatch'] });
  deepEqual(workflowTriggers('on:\n  push:\n    branches:\n      - main\n      - "release/*"\n'), {
    events: ['push'],
    pushBranches: ['main', 'release/*'],
  });
  const run = (event: string, sha: string) => ({ event, head_branch: 'main', head_sha: sha });
  deepEqual(deployProblems('w.yml', yaml, [run('push', 'a'), run('workflow_dispatch', 'a')]), []);
  deepEqual(deployProblems('w.yml', yaml, [run('push', 'a'), run('workflow_dispatch', 'b')]), [
    'w.yml: main commit b has only workflow_dispatch runs',
  ]);
  deepEqual(deployProblems('w.yml', 'on: workflow_dispatch\n', []), [
    'w.yml: push is not among its triggers (workflow_dispatch)',
    'w.yml: no push run on main',
  ]);
  deepEqual(deployProblems('w.yml', 'on:\n  push:\n    branches: [dev]\n', [run('push', 'a')]), [
    'w.yml: push is limited to branches dev, without main',
  ]);
});

test('the timeline interval matches the job record within one minute', () => {
  ok(intervalMatches(['Busy 10:04 – 10:09'], '2026-11-26T10:04:40Z', '2026-11-26T10:09:10Z'));
  ok(intervalMatches(['10:04 AM', '10:09 AM'], '2026-11-26T10:04:10Z', '2026-11-26T10:09:10Z'));
  equal(intervalMatches(['Busy 10:04 – 10:09'], '2026-11-26T10:07:00Z', '2026-11-26T10:09:10Z'), false);
  equal(intervalMatches([], '2026-11-26T10:04:00Z', '2026-11-26T10:09:00Z'), false);
});

test('dates are compared across locales by format and shifted across time zones', () => {
  const utc = dateTexts(['Nov 26, 2026, 10:04', 'Runner 1', '24 hours', 'started 10:15 PM']);
  deepEqual(utc, ['Nov 26, 2026, 10:04', 'started 10:15 PM']);
  deepEqual(localeProblems(utc, [...utc]), []);
  deepEqual(localeProblems([], []), ['no date or time text on the page']);
});

test('clock values are read to the second and minutes stay as before', () => {
  equal(clockSeconds('Data from 20:22:16'), 20 * 3600 + 22 * 60 + 16);
  equal(clockSeconds('10:15 PM'), 22 * 3600 + 15 * 60);
  equal(clockSeconds('12:05:09 AM'), 5 * 60 + 9);
  equal(clockSeconds('Runner 1'), undefined);
  equal(clockMinutes('20:22:59'), 20 * 60 + 22);
  deepEqual(clockValues('Busy 10:04 – 10:09:30'), [10 * 3600 + 4 * 60, 10 * 3600 + 9 * 60 + 30]);
});

test('the date format abstracts values and keeps separators, order, month style and AM/PM', () => {
  equal(dateFormat('Nov 26, 2026, 10:04'), '{Mon} {n}, {n}, {n}:{n}');
  equal(dateFormat('Wednesday, November 9, 2026 9:04 pm'), '{Weekday}, {Month} {n}, {n} {n}:{n} {ap}');
  ok(sameDateFormat('May 1, 2026', 'Apr 30, 2026'));
  ok(sameDateFormat('April 30, 2026', 'May 1, 2026'));
  equal(sameDateFormat('Apr 30, 2026', 'April 30, 2026'), false);
  equal(sameDateFormat('26. Dez. 2026', '26. Dec. 2026'), false);
});

test('R9.7 locale texts read from separate servers pass across second, minute and midnight boundaries', () => {
  // The lists of release gate run 46493942728, one second apart between the two servers' reads.
  const zh = ['20:22:16', 'Data from 20:22:16', '20:22:16', '20:22:16', 'Data from 20:22:16'];
  const de = ['20:22:17', 'Data from 20:22:17', '20:22:17', '20:22:17', 'Data from 20:22:17'];
  deepEqual(localeProblems(zh, de, ['zh-TW', 'de-DE']), []);
  deepEqual(localeProblems(['Nov 26, 2026, 10:04'], ['Nov 26, 2026, 10:05']), []);
  deepEqual(localeProblems(['10:04:59'], ['10:05:00']), []);
  deepEqual(localeProblems(['Nov 26, 2026, 23:59:59'], ['Nov 27, 2026, 00:00:00']), []);
});

test('R9.7 locale problems name the format, language, count and skew that differ', () => {
  const names: [string, string] = ['zh-TW', 'de-DE'];
  deepEqual(localeProblems(['Nov 26, 2026, 10:04'], ['26.11.2026, 10:04'], names), [
    'text 0 differs in format: "Nov 26, 2026, 10:04" under zh-TW vs "26.11.2026, 10:04" under de-DE',
  ]);
  deepEqual(localeProblems(['a', 'started 22:15'], ['a', 'started 10:15 PM'], names), [
    'text 1 differs in format: "started 22:15" under zh-TW vs "started 10:15 PM" under de-DE',
  ]);
  ok(
    localeProblems(['Dec 26, 2026, 10:04'], ['26. Dez. 2026, 10:04']).some((p) => p.startsWith('text 0 differs in format')),
  );
  deepEqual(localeProblems(['2026年11月26日 10:04'], ['2026年11月26日 10:04']), [
    '"2026年11月26日 10:04" is not in an English format',
    '"2026年11月26日 10:04" is not in an English format',
  ]);
  deepEqual(localeProblems(['10:04', '10:05'], ['10:04'], names), [
    '2 texts under zh-TW vs 1 under de-DE; text 1 "10:05" under zh-TW has no partner',
  ]);
  deepEqual(localeProblems(['10:04:00'], ['10:09:00'], names), [
    `text 0 "10:04:00" vs "10:09:00" differs in clock value by 300 s, beyond ${READ_SKEW_SECONDS} s`,
  ]);
});

test('R9.7 Asia/Taipei times are shifted by 8 h within the read skew', () => {
  ok(shiftedBy(['Nov 26, 2026, 10:04'], ['Nov 26, 2026, 18:04'], 480).ok);
  ok(shiftedBy(['Nov 26, 2026, 20:00'], ['Nov 27, 2026, 04:00'], 480).ok);
  ok(shiftedBy(['20:22:16'], ['04:22:17'], 480).ok);
  ok(shiftedBy(['10:04'], ['18:05'], 480).ok);
  ok(shiftedBy(['20:00:59'], ['04:01:00'], 480).ok);
  deepEqual(shiftedBy(['x', '10:04'], ['y', '10:04'], 480), {
    ok: false,
    closest: { index: 1, a: '10:04', b: '10:04', shiftSeconds: 0 },
  });
  deepEqual(shiftedBy(['10:04'], ['18:10'], 480), {
    ok: false,
    closest: { index: 0, a: '10:04', b: '18:10', shiftSeconds: 8 * 3600 + 360 },
  });
  deepEqual(shiftedBy(['Runner 1'], ['10:04'], 480), { ok: false });
});

test('the R9.20 target F needs scope+pause without shaped and the open, undelivered, paused blocker A', () => {
  const F = { number: 6, title: 'F', labels: ['scope', 'pause'] };
  const A = { id: 1, number: 1, title: 'A', labels: ['scope', 'pause'], state: 'open' };
  deepEqual(pauseResumePreconditions(F, A, [{ id: 1 }]), []);
  deepEqual(pauseResumePreconditions(F, A, []), ['F is not Blocked by A']);
  deepEqual(pauseResumePreconditions(F, { ...A, labels: ['scope'] }, [{ id: 1 }]), ['A is open with [scope]']);
  deepEqual(pauseResumePreconditions(F, { ...A, state: 'closed', labels: ['delivered'] }, [{ id: 1 }]), [
    'A is closed with [delivered]',
  ]);
  deepEqual(pauseResumePreconditions({ ...F, labels: ['scope', 'shaped', 'pause'] }, A, [{ id: 1 }]), [
    'F has [scope, shaped, pause]',
  ]);
});

// A minimal status schema with gh-nibfin's structure: a oneOf of views, the repo view's
// `image` and `nibfinRun` reached through local $defs references.
const STATUS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  oneOf: [{ $ref: '#/$defs/status.PersonView' }, { $ref: '#/$defs/status.RepoView' }],
  $defs: {
    'op.Error': { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } },
    'status.PersonView': { type: 'object', properties: { repos: { type: 'array' } } },
    'status.RepoView': {
      type: 'object',
      properties: {
        image: { $ref: '#/$defs/status.RepoImage' },
        latestImage: { type: 'object', properties: { ref: { type: ['string', 'null'] } } },
        nibfinRun: { $ref: '#/$defs/status.NibfinRun' },
      },
    },
    'status.RepoImage': {
      type: 'object',
      properties: {
        set: { type: 'string' },
        ref: { type: ['string', 'null'] },
        latest: { type: ['boolean', 'null'] },
        error: { $ref: '#/$defs/op.Error' },
      },
    },
    'status.NibfinRun': {
      type: 'object',
      properties: {
        usesNibfin: { type: 'boolean' },
        succeeded: { type: 'boolean' },
        error: { $ref: '#/$defs/op.Error' },
      },
    },
  },
};
const REF = 'ghcr.io/taco3064/nibfin@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const RUN_OK = { usesNibfin: true, succeeded: true };
const lightsOf = (doc: unknown, schema: unknown = STATUS_SCHEMA) =>
  expectedLights((path) => schemaHasField(schema, path), doc);
const stateOfLight = (e: { state?: string } | object) => ('state' in e ? e.state : undefined);
const OPTS = { schemaPath: '/w/gh-nibfin/schema/status.schema.json', waitedMs: 10_000 };

test('the image light is derived from /image: a latest pin is good, an old, missing or unreadable pin is bad', () => {
  const latest = lightsOf({ image: { set: 'execution', ref: REF, latest: true }, nibfinRun: RUN_OK });
  equal(stateOfLight(latest.image), 'good');
  deepEqual(latest.image, {
    fields: ['/image/set="execution"', `/image/ref="${REF}"`, '/image/latest=true', '/image/error=absent'],
    state: 'good',
  });
  equal(stateOfLight(lightsOf({ image: { set: 'execution', ref: REF, latest: false } }).image), 'bad');
  equal(stateOfLight(lightsOf({ image: { set: 'execution', ref: null, latest: null } }).image), 'bad');
  equal(stateOfLight(lightsOf({ image: { set: 'execution', ref: REF, latest: null } }).image), 'neutral');
  equal(stateOfLight(lightsOf({ image: { set: 'peer', ref: null, latest: null } }).image), 'neutral');
  // latestImage.ref never stands in for the repository's pin.
  equal(stateOfLight(lightsOf({ latestImage: { ref: REF }, image: { set: 'execution', ref: null } }).image), 'bad');
  const err = lightsOf({
    image: { ref: null, latest: null, error: { code: 'workflow_unreadable', message: 'HTTP 404' } },
  }).image;
  equal(stateOfLight(err), 'bad');
  ok(JSON.stringify(err).includes('workflow_unreadable'));
  const p = lightProblem('image', 'Image Latest image', err, OPTS);
  ok(p?.includes('/image/error={"code":"workflow_unreadable","message":"HTTP 404"}'), p);
  ok(p?.includes('→ bad') && p.includes('"Image Latest image"'), p);
});

test('the Workflows light is derived from /image/set and /image/error', () => {
  equal(stateOfLight(lightsOf({ image: { set: 'execution', ref: REF, latest: true } }).workflows), 'good');
  equal(stateOfLight(lightsOf({ image: { set: 'peer', ref: null, latest: null } }).workflows), 'good');
  equal(stateOfLight(lightsOf({ image: { set: 'none', ref: null, latest: null } }).workflows), 'neutral');
  const bad = lightsOf({ image: { set: 'execution', ref: null, error: { code: 'workflow_unreadable', message: 'x' } } });
  equal(stateOfLight(bad.workflows), 'bad');
  equal(lightProblem('workflows', 'Workflows Could not be read', bad.workflows, OPTS), undefined);
  const good = lightsOf({ image: { set: 'execution', ref: REF, latest: true } }).workflows;
  equal(lightProblem('workflows', 'Workflows Execution set nibfin-job.yml found', good, OPTS), undefined);
  equal(lightProblem('workflows', 'Workflows Peer set nibfin-issue.yml found', good, OPTS), undefined);
  equal(
    lightProblem('workflows', 'Workflows Unknown workflow set', good, OPTS),
    'Workflows: read /image/set="execution", /image/error=absent → good; the light says "Workflows Unknown workflow set"',
  );
  const none = lightsOf({ image: { set: 'none', ref: null, latest: null } }).workflows;
  equal(lightProblem('workflows', 'Workflows No Nibfin workflows', none, OPTS), undefined);
});

test('the Nibfin-run light is derived from /nibfinRun', () => {
  const ok1 = lightsOf({ nibfinRun: RUN_OK }).nibfinRun;
  const no = lightsOf({ nibfinRun: { usesNibfin: true, succeeded: false } }).nibfinRun;
  const unused = lightsOf({ nibfinRun: { usesNibfin: false, succeeded: false } }).nibfinRun;
  equal(stateOfLight(ok1), 'good');
  equal(stateOfLight(no), 'bad');
  equal(stateOfLight(unused), 'neutral');
  equal(stateOfLight(lightsOf({ nibfinRun: { ...RUN_OK, error: { code: 'x', message: 'y' } } }).nibfinRun), 'bad');
  equal(lightProblem('nibfinRun', 'Nibfin runs A Nibfin run succeeded after the last change', ok1, OPTS), undefined);
  equal(lightProblem('nibfinRun', 'Nibfin runs No successful Nibfin run since the last change', no, OPTS), undefined);
  ok(lightProblem('nibfinRun', 'Nibfin runs No successful Nibfin run since the last change', ok1, OPTS));
  equal(lightProblem('nibfinRun', 'Nibfin runs Does not use Nibfin', unused, OPTS), undefined);
  ok(lightProblem('nibfinRun', 'Nibfin runs A Nibfin run succeeded after the last change', unused, OPTS));
  const unreadable = lightsOf({}).nibfinRun;
  ok('unreadable' in unreadable);
  ok(lightProblem('nibfinRun', 'Nibfin runs Could not be read', unreadable, OPTS)?.includes('not judged'));
});

test('the image light reads the Dashboard labels', () => {
  const at = (image: unknown) => lightsOf({ image }).image;
  const good = at({ set: 'execution', ref: REF, latest: true });
  const old = at({ set: 'execution', ref: REF, latest: false });
  const unknown = at({ set: 'execution', ref: REF, latest: null });
  equal(lightProblem('image', 'Image Latest image sha256:0123456789ab', good, OPTS), undefined);
  equal(lightProblem('image', 'Image Not the latest image sha256:0123456789ab', old, OPTS), undefined);
  ok(lightProblem('image', 'Image Not the latest image', good, OPTS));
  equal(lightProblem('image', 'Image Latest image unknown', unknown, OPTS), undefined);
  ok(lightProblem('image', 'Image Latest image', old, OPTS));
  equal(lightProblem('image', 'Image No valid image pin', at({ set: 'execution', ref: null }), OPTS), undefined);
  equal(lightProblem('image', 'Image Peer set: no image pin', at({ set: 'peer', ref: null }), OPTS), undefined);
});

test('a light still loading is never judged good or bad, and the failure quotes its text', () => {
  const images = [
    { set: 'execution', ref: REF, latest: true },
    { set: 'execution', ref: REF, latest: false },
    { set: 'execution', ref: REF, latest: null },
  ];
  for (const image of images) {
    const e = lightsOf({ image }).image;
    const p = lightProblem('image', 'Image Comparing with the latest image… sha256:0123456789ab', e, OPTS);
    ok(p?.startsWith('Image: still loading after 10 s, not judged; read /image/set="execution"'), p);
    ok(p?.includes('"Image Comparing with the latest image… sha256:0123456789ab"'), p);
  }
  const w = lightsOf({ image: images[0] }).workflows;
  ok(lightProblem('workflows', 'Workflows Reading the workflows…', w, OPTS)?.includes('still loading'));
  const r = lightsOf({ nibfinRun: RUN_OK }).nibfinRun;
  ok(lightProblem('nibfinRun', 'Nibfin runs Reading the Nibfin run…', r, OPTS)?.includes('still loading'));
  ok(lightProblem('image', 'Image Reading the image pin…', lightsOf({ image: images[0] }).image, OPTS));
  for (const label of [
    'A Nibfin run succeeded after the last change',
    'No successful Nibfin run since the last change',
    'Does not use Nibfin',
    'Could not be read',
    'Latest image',
    'Not the latest image',
    'Latest image unknown',
    'No valid image pin',
    'Peer set: no image pin',
    'Image could not be read',
    'Execution set nibfin-job.yml found',
    'Peer set nibfin-issue.yml found',
    'No Nibfin workflows',
    'Unknown workflow set',
  ])
    equal(LIGHT_LOADING.test(label), false, label);
});

test('a light whose fields the schema lacks names the missing schema path and is not judged', () => {
  const schema = structuredClone(STATUS_SCHEMA) as typeof STATUS_SCHEMA;
  delete (schema.$defs['status.RepoImage'].properties as Record<string, unknown>).latest;
  const e = lightsOf({ image: { set: 'execution', ref: REF, latest: true } }, schema);
  deepEqual(e.image, { missing: ['/image/latest'] });
  equal(stateOfLight(e.workflows), 'good');
  equal(
    lightProblem('image', 'Image Latest image', e.image, OPTS),
    'Image: /w/gh-nibfin/schema/status.schema.json defines no /image/latest; R9.4 cannot be judged for this light',
  );
});

test('the session comes from the exchange response body or header', () => {
  equal(sessionFrom({ status: 200, body: '{"session":"s1"}', headers: {} }), 's1');
  equal(sessionFrom({ status: 200, body: '', headers: { 'x-nibfin-session': 's2' } }), 's2');
  equal(sessionFrom({ status: 200, body: '{"ok":true}', headers: {} }), undefined);
});

test('the command schema comes from a 2xx JSON /api/commands reply; anything else fails R9.13 with the cause', () => {
  const command = { name: 'init', flags: [{ name: 'repo', param: 'repo', required: false }] };
  const expected = new Map([['init', [{ name: 'repo', required: false, values: [] }]]]);
  deepEqual(commandSchemaFrom({ status: 200, body: JSON.stringify({ commands: [command] }) }), expected);
  deepEqual(commandSchemaFrom({ status: 200, body: JSON.stringify([command]) }), expected);
  throws(
    () => commandSchemaFrom({ status: 401, body: 'missing session' }),
    /^Error: R9\.13 \(R5\.23\): .*HTTP 401: missing session/,
  );
  throws(() => commandSchemaFrom({ status: 404, body: '' }), /R9\.13.*HTTP 404/);
  throws(() => commandSchemaFrom({ status: 200, body: '<html>Dashboard</html>' }), /R9\.13.*not JSON \(/);
  throws(() => commandSchemaFrom({ status: 200, body: '{"ok":true}' }), /R9\.13.*no commands/);
  throws(
    () => commandSchemaFrom({ status: 500, body: 'x'.repeat(1000) }),
    (e: Error) => /HTTP 500/.test(e.message) && e.message.length < 400,
  );
});

test('a view header marks Live or manual refresh only in the marker wording; controls are neither (R9.8)', () => {
  const controls = ['Me', 'Repo', 'Runner', 'Refresh'];
  equal(classifyUpdateMarker(['Live']), 'live');
  equal(classifyUpdateMarker(['  Live ']), 'live');
  equal(classifyUpdateMarker([...controls, 'Live']), 'live');
  equal(classifyUpdateMarker(['Updates on Refresh']), 'manual');
  equal(classifyUpdateMarker(['Live updates off']), 'manual');
  equal(classifyUpdateMarker([...controls, 'Updates on Refresh']), 'manual');
  equal(classifyUpdateMarker([...controls, 'Live updates off']), 'manual');
  equal(classifyUpdateMarker(['Paused updates']), 'manual');
  equal(classifyUpdateMarker(['Refresh']), 'neither');
  equal(classifyUpdateMarker(['Refreshing…']), 'neither');
  equal(classifyUpdateMarker(controls), 'neither');
  equal(classifyUpdateMarker(['Live … Refresh']), 'neither');
  equal(classifyUpdateMarker([]), 'neither');
  equal(classifyUpdateMarker(['']), 'neither');
  equal(classifyUpdateMarker(['Live', 'Updates on Refresh']), 'both');
});

test('a view still on its first read is loading, not an R9.8 marker failure; once loaded the marker rule applies (R9.8, R9.34)', () => {
  const controls = ['Me', 'Repo', 'Runner'];
  const loaded = 'Me Repo Runner Refresh Open Issues 3 owner/repo#1 Add login';
  // loading
  equal(updateMarkerState(['Refreshing…'], 'No data yet Refreshing…'), 'loading');
  equal(updateMarkerState(['Refreshing...'], ''), 'loading');
  equal(updateMarkerState([...controls, 'Refresh'], 'Me Repo Runner Refresh No data yet'), 'loading');
  equal(updateMarkerState([], 'No data yet'), 'loading');
  equal(updateMarkerState([...controls, 'Refreshing…'], 'Me Repo Runner Refreshing…'), 'loading');
  // loaded-Live, even with a stray "No data yet" somewhere on the page
  equal(updateMarkerState(['Live'], loaded), 'live');
  equal(updateMarkerState([...controls, 'Live'], 'No data yet Live'), 'live');
  equal(updateMarkerState(['Live', 'Refreshing…'], loaded), 'live');
  // loaded-manual
  equal(updateMarkerState(['Updates on Refresh'], loaded), 'manual');
  equal(updateMarkerState(['Live updates off'], loaded), 'manual');
  // both markers
  equal(updateMarkerState(['Live', 'Updates on Refresh'], loaded), 'both');
  equal(updateMarkerState(['Live', 'Updates on Refresh'], 'No data yet'), 'both');
  // neither marker after loading
  equal(updateMarkerState([...controls, 'Refresh'], loaded), 'neither');
  equal(updateMarkerState([], ''), 'neither');
  equal(updateMarkerState(['Refreshing data for owner/repo'], loaded), 'neither');
});

test('a summary count is the standalone number next to its word, never a login or a reference (R9.1)', () => {
  equal(countNear('taco3064 on github.com Open Issues 14', /open(?: issues?)?/), 14);
  equal(
    countNear(
      'Open Issues with scope or request assigned to taco3064 on github.com Open Issues 14',
      /open(?: issues?)?/,
    ),
    14,
  );
  equal(countNear('Open Issues 14', /open(?: issues?)?/), 14);
  equal(countNear('14 open', /open(?: issues?)?/), 14);
  equal(countNear('Shape 3 Deliver 2', /Shape/), 3);
  equal(countNear('Shape 3 Deliver 2', /Deliver/), 2);
  equal(countNear('Open #12', /open/), undefined);
  equal(countNear('Waiting on repo#12', /waiting on/), undefined);
  equal(countNear('Open Issues for taco3064', /open(?: issues?)?/), undefined);
  equal(countNear('', /open/), undefined);
  equal(countNear('Reopened 3', /open/), undefined);
});

test('summary tile layouts give each count its own word (R9.1)', () => {
  const open = 'Open Issues\n14\nIssues\nShape 3\nDeliver 2';
  equal(countNear(open, /open(?: issues?)?/), 14);
  equal(countNear(open, /Shape/), 3);
  equal(countNear(open, /Deliver/), 2);
  const runs = 'Runs\n7 runs\nSucceeded 3\nFailed 1\nRunning 0';
  deepEqual(
    [/succeeded/, /failed/, /running/].map((w) => countNear(runs, w)),
    [3, 1, 0],
  );
  equal(countNear(runs, /skipped or cancell?ed/), undefined);
  const mixed = '7 runs Succeeded 3 Failed 1 Running 0 Skipped or cancelled 3';
  deepEqual(
    [/succeeded/, /failed/, /running/, /skipped or cancell?ed/].map((w) => countNear(mixed, w)),
    [3, 1, 0, 3],
  );
  const runners = 'Runners\n2 online · 0 busy\nMemory 3.1 GiB of 7.6 GiB in use';
  equal(countNear(runners, /online/), 2);
  equal(countNear(runners, /busy/), 0);
  ok(hasCount(runners));
  ok(!hasCount('Reading the host… 3.1 GiB #12 taco3064'));
  ok(!hasCount(''));
});

test('pauseAppeared: only a new Resume control or a new pause marker shows the pause', () => {
  const B = { present: true, text: 'D Shape Deliver Done pending Pause', pauseControls: 1, resumeControls: 0 };
  ok(
    pauseAppeared(B, {
      present: true,
      text: 'D Shape Deliver Done pending paused Resume',
      pauseControls: 0,
      resumeControls: 1,
    }),
  );
  equal(pauseAppeared(B, B), false);
  equal(pauseAppeared(B, { ...B, text: `${B.text} e2e-plain` }), false);
  equal(pauseAppeared(B, { present: false, text: '', pauseControls: 0, resumeControls: 0 }), false);
  equal(pauseAppeared(B, { present: true, text: '  ', pauseControls: 0, resumeControls: 1 }), false);
  equal(
    pauseAppeared(B, { present: true, text: 'D Shape Deliver Done pending', pauseControls: 0, resumeControls: 0 }),
    false,
  );
  ok(pauseAppeared(B, { ...B, text: 'D Shape Deliver Done pending paused Pause' }));
  equal(describePauseView({ present: false, text: '', pauseControls: 0, resumeControls: 0 }), 'not listed');
  ok(describePauseView({ ...B, text: `a\n${'x'.repeat(300)}` }).endsWith('…"'));
});

// A pending Issue in Needs your action offers Resume only (R9.52, R9.55); the edit adds a Paused marker.
const ACT = {
  present: true,
  text: '#338 D Scope Shape Deliver Done Needs your action No repair record covers this stop yet; see the pending comment Repair Resume',
  pauseControls: 0,
  resumeControls: 1,
};

test('pauseAppeared: a Resume control D already had does not count, a new pause marker does', () => {
  ok(pauseAppeared(ACT, { ...ACT, text: ACT.text.replace('Repair Resume', 'Paused Repair Resume') }));
  equal(pauseAppeared(ACT, ACT), false);
  equal(pauseAppeared(ACT, { ...ACT, text: `${ACT.text} e2e-plain` }), false);
  const worded = { ...ACT, text: `${ACT.text} paused by owner` };
  equal(pauseAppeared(worded, worded), false);
  const P = { present: true, text: 'D Shape Deliver Done pending Pause', pauseControls: 1, resumeControls: 0 };
  equal(pauseAppeared(P, { ...P, text: 'D Shape Pause Deliver Done pending' }), false);
});

// The reads after a Live view missed D's pause: GitHub, status --json and a fresh page have it, the Live page does not.
const PAUSED_VIEW = { ...ACT, text: ACT.text.replace('Repair Resume', 'Paused Repair Resume') };
const MISS: LiveMissReads = {
  github: { ok: true, value: { labels: ['scope', 'pending', 'pause'] } },
  status: { ok: true, value: { listed: true, labels: ['scope', 'pending', 'pause'], pause: true, pending: true } },
  fresh: { ok: true, value: PAUSED_VIEW },
  liveMarker: { ok: true, value: 'live' },
  liveSameDocument: { ok: true, value: true },
  live: { ok: true, value: ACT },
  before: ACT,
};

test('liveMissDiagnosis: a fresh read with the pause and a Live page without it name the Live path', () => {
  const d = liveMissDiagnosis(MISS);
  equal(d.verdict, 'live-lost');
  ok(d.text.startsWith('a fresh read has the pause but the Live page did not show it'), d.text);
  ok(d.text.includes('GitHub labels: [scope, pending, pause]'), d.text);
  ok(d.text.includes('status --json: labels [scope, pending, pause], pause true, pending true'), d.text);
  ok(d.text.includes(`fresh page: ${describePauseView(PAUSED_VIEW)}`), d.text);
  ok(d.text.includes('Live page marker: live'), d.text);
  ok(d.text.includes('Live page document: kept'), d.text);
  ok(d.text.includes(`Live page last read: ${describePauseView(ACT)}`), d.text);
});

test('liveMissDiagnosis: GitHub without pause is run state, not an R9.24 verdict', () => {
  const d = liveMissDiagnosis({ ...MISS, github: { ok: true, value: { labels: ['scope', 'pending'] } } });
  equal(d.verdict, 'github-lacks');
  ok(d.text.startsWith('GitHub had no pause yet (run state, not an R9.24 verdict)'), d.text);
  ok(d.text.includes('GitHub labels: [scope, pending]'), d.text);
});

test("liveMissDiagnosis: a fresh page without the pause names gh-nibfin's read", () => {
  const d = liveMissDiagnosis({ ...MISS, fresh: { ok: true, value: ACT }, status: { ok: true, value: { listed: false } } });
  equal(d.verdict, 'read-lacks');
  ok(d.text.startsWith("gh-nibfin's read lacks the pause"), d.text);
  ok(d.text.includes('status --json: D not listed'), d.text);
  const missing = { present: false, text: '', pauseControls: 0, resumeControls: 0 };
  equal(liveMissDiagnosis({ ...MISS, fresh: { ok: true, value: missing } }).verdict, 'read-lacks');
});

test('liveMissDiagnosis: an unreadable GitHub or fresh read is named with its reason', () => {
  const g = liveMissDiagnosis({ ...MISS, github: { ok: false, error: 'HTTP 502' } });
  equal(g.verdict, 'unreadable');
  ok(g.text.startsWith('unreadable: GitHub labels not read (HTTP 502)'), g.text);
  ok(g.text.includes('GitHub labels: unreadable (HTTP 502)'), g.text);
  const f = liveMissDiagnosis({ ...MISS, fresh: { ok: false, error: 'gh nibfin dashboard did not start' } });
  equal(f.verdict, 'unreadable');
  ok(f.text.startsWith('unreadable: fresh read failed (gh nibfin dashboard did not start)'), f.text);
  const s = liveMissDiagnosis({
    ...MISS,
    status: { ok: false, error: 'gh nibfin status --json exited 1: boom' },
    liveMarker: { ok: false, error: 'no marker' },
    liveSameDocument: { ok: true, value: false },
  });
  // The status read and the Live page's marker and document are evidence, not inputs to the verdict.
  equal(s.verdict, 'live-lost');
  ok(s.text.includes('status --json: unreadable (gh nibfin status --json exited 1: boom)'), s.text);
  ok(s.text.includes('Live page marker: unreadable (no marker)'), s.text);
  ok(s.text.includes('Live page document: reloaded'), s.text);
});

test('liveMissDiagnosis: a pause the Live page shows only on the last read is a late update', () => {
  const late = liveMissDiagnosis({ ...MISS, live: { ok: true, value: PAUSED_VIEW } });
  equal(late.verdict, 'late-live');
  ok(late.text.startsWith('the Live page showed the pause only after the window (late update of the Live page)'), late.text);
  const P = { present: true, text: 'D Shape Deliver Done pending Pause', pauseControls: 1, resumeControls: 0 };
  const resumed = { present: true, text: 'D Shape Deliver Done pending Resume', pauseControls: 0, resumeControls: 1 };
  const byControl = liveMissDiagnosis({
    ...MISS,
    before: P,
    fresh: { ok: false, error: 'x' },
    live: { ok: true, value: resumed },
  });
  equal(byControl.verdict, 'late-live');
  equal(liveMissDiagnosis({ ...MISS, live: { ok: false, error: 'page closed' } }).verdict, 'live-lost');
});

test('pauseMarkers and pausePreconditionProblem: Pause control labels are not markers', () => {
  const P = { present: true, text: 'D Shape Deliver Done pending Pause', pauseControls: 1, resumeControls: 0 };
  equal(pauseMarkers(P), 0);
  equal(pausePreconditionProblem(P), undefined);
  equal(pauseMarkers(ACT), 0);
  equal(pausePreconditionProblem(ACT), undefined);
  const actPaused = { ...ACT, text: `${ACT.text} Paused` };
  equal(pauseMarkers(actPaused), 1);
  equal(pausePreconditionProblem(actPaused), 'already shows a pause marker');
  equal(pausePreconditionProblem({ ...P, text: `${P.text} Paused` }), 'already shows a pause marker');
  equal(pausePreconditionProblem({ present: false, text: '', pauseControls: 0, resumeControls: 0 }), 'not listed');
  equal(pausePreconditionProblem({ present: true, text: '  ', pauseControls: 0, resumeControls: 1 }), 'not listed');
  equal(
    pausePreconditionProblem({ present: true, text: 'D Shape Deliver Done', pauseControls: 0, resumeControls: 0 }),
    'no Pause or Resume control',
  );
});

test('the login start matcher takes start, log in, continue, next, preview or confirm as a leading whole word', () => {
  for (const name of ['Start', 'Log in', 'Login', 'Continue', 'Start login', 'Next', 'Preview', 'Confirm'])
    ok(LOGIN_START.test(name), name);
  for (const name of ['Close', 'Cancel', 'Cancel login', 'Restart', 'Starting', 'Logout']) ok(!LOGIN_START.test(name), name);
});

test('an existing login is recognised only with the word already', () => {
  for (const t of ['Claude is already logged in', 'Already signed in as you', 'already  authenticated'])
    ok(ALREADY_LOGGED_IN.test(t), t);
  for (const t of ['Claude is not logged in', 'Logged in successfully', 'Sign in to continue'])
    ok(!ALREADY_LOGGED_IN.test(t), t);
});

test('the no-relayed-URL reason names each dialog step and what the dialog showed', () => {
  const base = {
    provider: { kind: 'set' } as const,
    start: { kind: 'clicked', name: 'Start login' } as const,
    confirm: { kind: 'clicked', name: 'Apply' } as const,
    waitedMs: 180_000,
    buttons: ['Cancel'],
    fields: [{ role: 'combobox', name: 'Provider' }],
    text: 'Waiting for the CLI…\n  still   waiting ',
  };
  equal(
    noRelayedUrlObserved(base),
    'no https URL after 180 s; provider: set to claude; start: clicked "Start login"; confirm: clicked "Apply"; ' +
      'dialog buttons: "Cancel"; ' +
      'dialog fields: combobox "Provider"; dialog text ends: "Waiting for the CLI… still waiting"',
  );
  const absent = noRelayedUrlObserved({ ...base, provider: { kind: 'absent' }, buttons: [], fields: undefined });
  ok(absent.includes('; provider: no provider field;'), absent);
  ok(absent.includes('; dialog buttons: none; dialog fields: could not be read;'), absent);
  const failed = noRelayedUrlObserved({
    ...base,
    provider: { kind: 'failed', error: 'locator.selectOption: Timeout 500ms exceeded.' },
  });
  ok(failed.includes('; provider: could not be set: locator.selectOption: Timeout 500ms exceeded.;'), failed);
  const already = noRelayedUrlObserved({ ...base, provider: { kind: 'already' } });
  ok(already.includes('; provider: claude already selected;'), already);
  equal(
    noRelayedUrlObserved({ ...base, start: { kind: 'not-needed', why: 'url' } }).split('; ')[2],
    'start: not needed (the dialog showed a URL)',
  );
  equal(
    noRelayedUrlObserved({ ...base, start: { kind: 'not-needed', why: 'code field' } }).split('; ')[2],
    'start: not needed (the dialog showed a code field)',
  );
  const none = noRelayedUrlObserved({ ...base, start: { kind: 'none', waitedMs: 15_000, shown: ['Close', 'Help'] } });
  ok(none.includes(`; start: no ${LOGIN_START} control appeared within 15 s; buttons shown: "Close", "Help";`), none);
  const unread = noRelayedUrlObserved({ ...base, start: { kind: 'none', waitedMs: 1_250, shown: undefined } });
  ok(unread.includes('within 1.3 s; the buttons shown could not be read;'), unread);
  ok(!none.includes('existing login'), none);
});

test('the no-relayed-URL reason names the confirm step right after the start step', () => {
  const base = {
    provider: { kind: 'absent' } as const,
    start: { kind: 'clicked', name: 'Preview' } as const,
    waitedMs: 180_000,
    buttons: [],
    fields: [],
    text: '',
  };
  const confirmPart = (confirm: Parameters<typeof noRelayedUrlObserved>[0]['confirm']) =>
    noRelayedUrlObserved({ ...base, confirm }).split('; ')[3];
  equal(confirmPart({ kind: 'clicked', name: 'Apply' }), 'confirm: clicked "Apply"');
  equal(
    confirmPart({ kind: 'not-needed', why: 'no start click' }),
    'confirm: not needed (no start control was clicked)',
  );
  equal(
    confirmPart({ kind: 'not-needed', why: 'start confirmed' }),
    'confirm: not needed (the start control confirmed)',
  );
  equal(confirmPart({ kind: 'not-needed', why: 'url' }), 'confirm: not needed (the dialog showed a URL)');
  equal(confirmPart({ kind: 'not-needed', why: 'code field' }), 'confirm: not needed (the dialog showed a code field)');
  const none = noRelayedUrlObserved({ ...base, confirm: { kind: 'none', waitedMs: 180_000, shown: ['Cancel', 'Close'] } });
  ok(none.includes(`; confirm: no ${CONFIRM} control appeared within 180 s; buttons shown: "Cancel", "Close";`), none);
  const unread = noRelayedUrlObserved({ ...base, confirm: { kind: 'none', waitedMs: 2_000, shown: undefined } });
  ok(unread.includes('; confirm: no /^(confirm|apply|run|yes|proceed)\\b/i control appeared within 2 s; the buttons shown could not be read;'), unread);
});

test('the no-relayed-URL reason quotes a line reporting an existing login and only the end of the text', () => {
  const m = noRelayedUrlObserved({
    provider: { kind: 'absent' },
    start: { kind: 'none', waitedMs: 15_000, shown: [] },
    confirm: { kind: 'not-needed', why: 'no start click' },
    waitedMs: 180_000,
    buttons: [],
    fields: [],
    text: `${'x'.repeat(400)}\nClaude: already   logged in (setup token)\nClose`,
  });
  ok(m.includes('; start: no /^(start|log ?in|continue|next|preview|confirm)\\b/i control appeared within 15 s; no buttons shown;'), m);
  ok(m.includes('; the dialog reports an existing login: "Claude: already logged in (setup token)";'), m);
  const tail = /dialog text ends: "([^"]*)"$/.exec(m)?.[1] ?? '';
  equal(tail.length, 300);
  ok(tail.endsWith('Claude: already logged in (setup token) Close'), tail);
});

const D_BEFORE = { present: true, text: 'D Shape Deliver Done Pause', pauseControls: 1, resumeControls: 0 };
const D_PAUSED = { present: true, text: 'D Shape Deliver Done Paused Resume', pauseControls: 0, resumeControls: 1 };

/** A scripted manual refresh: a fake clock and sleep, refresh methods and read results in order. */
function manualRun(reads: (typeof D_BEFORE)[], methods: ('Refresh control' | 'fresh view')[] = ['Refresh control']) {
  let t = 1_000;
  let r = 0;
  let m = 0;
  const calls = { reads: 0, refreshes: 0 };
  const run = pauseAfterManualRefresh({
    before: D_BEFORE,
    refresh: async () => {
      calls.refreshes++;
      t += 3_000;
      return methods[Math.min(m++, methods.length - 1)] as 'Refresh control' | 'fresh view';
    },
    read: async () => {
      calls.reads++;
      return reads[Math.min(r++, reads.length - 1)] as typeof D_BEFORE;
    },
    since: 0,
    boundMs: 60_000,
    everyMs: 2_000,
    attempts: 2,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  return { run, calls };
}

test('a pause that shows only on a later read after the manual refresh is accepted', async () => {
  const { run, calls } = manualRun([D_BEFORE, D_BEFORE, D_PAUSED]);
  const o = await run;
  equal(o.seen, true);
  equal(calls.refreshes, 1);
  equal(calls.reads, 3);
  deepEqual(o.refreshes, [{ method: 'Refresh control', atMs: 4_000 }]);
  equal(o.waitedMs, 4_000);
});

test('a pause that shows only after the second manual refresh is accepted', async () => {
  // 31 reads cover the first refresh's 60 s bound at 2 s intervals.
  const { run, calls } = manualRun([...Array<typeof D_BEFORE>(31).fill(D_BEFORE), D_PAUSED]);
  const o = await run;
  equal(o.seen, true);
  equal(calls.refreshes, 2);
  equal(o.refreshes.length, 2);
  equal(o.refreshes[1]?.method, 'Refresh control');
});

test('a missing or empty element after the manual refresh never counts as a pause', async () => {
  const { run } = manualRun([
    { present: false, text: '', pauseControls: 0, resumeControls: 0 },
    { present: true, text: '  ', pauseControls: 0, resumeControls: 3 },
  ]);
  const o = await run;
  equal(o.seen, false);
  equal(o.refreshes.length, 2);
});

test('a pause never shown after manual refreshes names the method, times, marker, header and wait', async () => {
  const { run } = manualRun([D_BEFORE]);
  const o = await run;
  equal(o.seen, false);
  equal(o.refreshes.length, 2);
  ok(o.waitedMs >= 2 * 60_000, `waited ${o.waitedMs}`);
  const msg = manualPauseMissed({
    outcome: o,
    before: D_BEFORE,
    boundMs: 60_000,
    marker: 'manual',
    header: 'Repo   view\n Updates on Refresh  Snapshot 10:42 Refresh',
  });
  ok(msg.startsWith('not shown after 2 refresh(es): Refresh control at +4 s, Refresh control at +'), msg);
  ok(msg.includes(' after the edit; waited '), msg);
  ok(msg.includes('(bound 60 s after each refresh)'), msg);
  ok(msg.includes('update marker after the last read: manual'), msg);
  ok(msg.includes('header: "Repo view Updates on Refresh Snapshot 10:42 Refresh"'), msg);
  ok(msg.includes(`before the edit: ${describePauseView(D_BEFORE)}`), msg);
  ok(msg.includes(`after the last read: ${describePauseView(D_BEFORE)}`), msg);

  const fresh = await manualRun([D_BEFORE], ['fresh view']).run;
  const freshMsg = manualPauseMissed({
    outcome: fresh,
    before: D_BEFORE,
    boundMs: 60_000,
    marker: 'unreadable (R9.8: …)',
    header: '',
  });
  ok(freshMsg.includes('fresh view at +4 s, fresh view at +'), freshMsg);
  ok(freshMsg.includes('update marker after the last read: unreadable (R9.8: …)'), freshMsg);
  ok(freshMsg.includes('header: (none)'), freshMsg);
  ok(manualPauseMissed({ outcome: fresh, before: D_BEFORE, boundMs: 60_000, marker: 'manual', header: 'x'.repeat(250) }).includes(`"${'x'.repeat(200)}…"`));
});

/** A scripted refresh-and-read of the repo view for fixture E: a fake clock and sleep, reads in order. */
function listedRun(reads: boolean[], methods: ('Refresh control' | 'fresh view')[] = ['fresh view']) {
  let t = 10_000;
  let r = 0;
  let m = 0;
  const calls = { reads: 0, refreshes: 0 };
  const run = afterManualRefresh({
    refresh: async () => {
      calls.refreshes++;
      t += 3_000;
      return methods[Math.min(m++, methods.length - 1)] as 'Refresh control' | 'fresh view';
    },
    read: async () => {
      calls.reads++;
      return { listed: reads[Math.min(r++, reads.length - 1)] as boolean };
    },
    seen: (v) => v.listed,
    initial: { listed: false },
    since: 5_000,
    boundMs: 60_000,
    everyMs: 2_000,
    attempts: 2,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  return { run, calls };
}

test('E listed on a read after the first manual refresh needs one refresh', async () => {
  const { run, calls } = listedRun([false, true]);
  const o = await run;
  equal(o.seen, true);
  equal(calls.refreshes, 1);
  equal(calls.reads, 2);
  deepEqual(o.refreshes, [{ method: 'fresh view', atMs: 8_000 }]);
  equal(o.waitedMs, 2_000);
  deepEqual(o.last, { listed: true });
});

test('E listed only after the retry uses the same refresh method twice', async () => {
  // 31 reads cover the first refresh's 60 s bound at 2 s intervals.
  const { run, calls } = listedRun([...Array<boolean>(31).fill(false), true]);
  const o = await run;
  equal(o.seen, true);
  equal(calls.refreshes, 2);
  deepEqual(
    o.refreshes.map((r) => r.method),
    ['fresh view', 'fresh view'],
  );
  equal(calls.reads, 32);
});

test('E never listed after manual refreshes waits out both bounds', async () => {
  const { run, calls } = listedRun([false], ['Refresh control']);
  const o = await run;
  equal(o.seen, false);
  equal(calls.refreshes, 2);
  equal(o.refreshes.length, 2);
  ok(o.waitedMs >= 2 * 60_000, `waited ${o.waitedMs}`);
  deepEqual(o.last, { listed: false });
});

test('E not listed in a Live view names the markers, header, Issues shown and timing', () => {
  const msg = issueNotListed({
    marker: 'live',
    markerAfter: 'live',
    header: 'Repo  view\n Live  owner/exec',
    shown: [
      { number: 12, title: 'nibfin-e2e fixture A\nShape Deliver Done' },
      { number: 15, title: 'x'.repeat(60) },
    ],
    sinceCreatedMs: 95_400,
    sinceJobStartMs: 91_000,
  });
  ok(msg.startsWith('not listed; update marker: live (after the last read: live); '), msg);
  ok(msg.includes('header: "Repo view Live owner/exec"'), msg);
  ok(msg.includes(`Issues shown: #12 "nibfin-e2e fixture A Shape Deliver Done", #15 "${'x'.repeat(39)}…"`), msg);
  ok(msg.endsWith('E created 95.4 s ago, its Job started 91 s ago'), msg);
  ok(!msg.includes('refreshes:'), msg);
});

test('E not listed in a manual view also names each refresh, the wait and the bound', () => {
  const msg = issueNotListed({
    marker: 'manual',
    markerAfter: 'unreadable (R9.8: no marker)',
    header: '',
    shown: [],
    refreshes: [
      { method: 'Refresh control', atMs: 4_000 },
      { method: 'Refresh control', atMs: 67_000 },
    ],
    waitedMs: 123_000,
    boundMs: 60_000,
    sinceCreatedMs: 130_000,
    sinceJobStartMs: 120_000,
  });
  ok(msg.includes('update marker: manual (after the last read: unreadable (R9.8: no marker))'), msg);
  ok(msg.includes('header: (none)'), msg);
  ok(msg.includes('Issues shown: none;'), msg);
  ok(
    msg.includes(
      'refreshes: Refresh control at +4 s, Refresh control at +67 s after E was created; waited 123 s in total (bound 60 s after each refresh)',
    ),
    msg,
  );
  ok(msg.endsWith('E created 130 s ago, its Job started 120 s ago'), msg);
});

test('E not listed with unreadable Issues, a long header and many Issues is trimmed', () => {
  const unread = issueNotListed({
    marker: 'live',
    markerAfter: 'live',
    header: 'h'.repeat(250),
    shown: undefined,
    sinceCreatedMs: 0,
    sinceJobStartMs: 0,
  });
  ok(unread.includes('Issues shown: could not be read;'), unread);
  ok(unread.includes(`header: "${'h'.repeat(200)}…"`), unread);
  const many = issueNotListed({
    marker: 'live',
    markerAfter: 'live',
    header: 'h',
    shown: Array.from({ length: 17 }, (_, i) => ({ number: i + 1, title: `T${i + 1}` })),
    sinceCreatedMs: 0,
    sinceJobStartMs: 0,
  });
  ok(many.includes('#15 "T15" … and 2 more;'), many);
  ok(!many.includes('#16'), many);
});
