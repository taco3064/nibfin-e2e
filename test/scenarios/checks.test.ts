import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { schemaHasField } from '../../scenarios/lib/schema.ts';
import { Check, withNote } from '../../scenarios/lib/check.ts';
import type { LiveMissReads, PauseView, ToggleMissReads } from '../../scenarios/dashboard/checks.ts';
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
  fieldProblems,
  fieldsFromAriaSnapshot,
  hasCount,
  intervalMatches,
  liveLeaks,
  liveWorkNames,
  localeProblems,
  parseSessionUrl,
  changingLightProblem,
  drawnRead,
  failedAnswer,
  servedImageProblem,
  servedStatus,
  expectedLights,
  LIGHT_LOADING,
  lightProblem,
  listedJobs,
  runRowsMissing,
  afterManualRefresh,
  issueNotListed,
  liveMissDiagnosis,
  toggleMissDiagnosis,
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
  TOKEN_PATTERN,
  updateMarkerState,
  fixtureLabelRestore,
  fixtureRestoreNote,
  fixtureRestoreProblem,
  FIXTURE_F,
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

test('quiet sandboxes: unpaused non-fixture stage Issues, open PRs, Job containers and nibfin-host or queued jobs are named', () => {
  const base: Parameters<typeof quietProblems>[0] = {
    containers: [{ repo: 'o/x', ids: [] }],
    jobs: { list: [] },
    worker: undefined,
    issues: [],
    pulls: [],
    fixtures: ['[e2e #298] Dashboard fixture E'],
  };
  deepEqual(quietProblems(base), []);
  deepEqual(
    quietProblems({
      ...base,
      containers: [{ repo: 'o/x', ids: ['0123456789abcdef'] }],
      jobs: { list: ['shape of o/x#1 (held with AGENT_RUN_FAILED)'] },
      worker: 'the Worker of o counts 2 queued and 0 running job(s)',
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
    }),
    [
      'Job container 0123456789ab of o/x is running',
      'nibfin-host has the shape of o/x#1 (held with AGENT_RUN_FAILED)',
      'the Worker of o counts 2 queued and 0 running job(s)',
      'o/x#1 is open with scope and neither pause nor pending',
      'o/x#6 is open with request and neither pause nor pending',
      'pull request #7 is open',
    ],
  );
  deepEqual(quietProblems({ ...base, jobs: { unread: 'its service is inactive' }, worker: { unread: 'HTTP 502' } }), [
    "nibfin-host's jobs could not be read: its service is inactive",
    "the Worker's queue could not be read: HTTP 502",
  ]);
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
        args: [{ name: 'provider', param: 'provider', required: true, values: ['claude', 'other'] }],
      },
    ],
  });
  deepEqual(schema.get('runner add'), [
    { name: 'count', required: false, values: [] },
    { name: 'provider', required: true, values: ['claude', 'other'] },
  ]);
  const fields = fieldsFromAriaSnapshot(
    '- dialog "Runner add":\n  - combobox "Provider":\n    - option "claude" [selected]\n    - option "other"\n  - spinbutton "Count"\n  - button "Preview"',
  );
  deepEqual(fields, [
    { role: 'combobox', name: 'Provider', options: ['claude', 'other'] },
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
    'runner add: field Provider offers no choice of claude, other',
  ]);
  deepEqual(
    fieldsFromAriaSnapshot(
      '- radiogroup "Provider":\n  - radio "claude"\n  - radio "other"\n- checkbox "Delete login"',
    ),
    [
      { role: 'radiogroup', name: 'Provider', options: ['claude', 'other'] },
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
      [{ name: 'provider', required: true, values: ['claude', 'other'] }],
      [{ role: 'combobox', name: 'Provider', required: false, options: ['Claude'] }],
    ),
    ['x: field Provider is not marked required', 'x: field Provider does not offer other'],
  );
});

test('a required mark in a dialog field name counts as marked required and plays no part in matching', () => {
  const inputs = [
    { name: 'provider', required: true, values: ['claude', 'other'] },
    { name: 'count', required: false, values: [] },
  ];
  const marked = fieldsFromAriaSnapshot(
    '- dialog "Runner add":\n  - radiogroup "provider <provider> (required)":\n    - radio "claude"\n    - radio "other"\n  - spinbutton "count <count>"',
  );
  deepEqual(marked, [
    { role: 'radiogroup', name: 'provider <provider> (required)', options: ['claude', 'other'] },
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
      { role: 'radiogroup', name: 'provider <provider> (required)', required: false, options: ['claude', 'other'] },
      { role: 'spinbutton', name: 'count <count> ( Required )', required: false },
    ]),
    ['runner add: field count <count> ( Required ) is marked required, the schema says optional'],
  );
  // A required input whose field shows neither the mark nor an attribute is still reported.
  deepEqual(
    fieldProblems('runner add', inputs, [
      { role: 'radiogroup', name: 'provider <provider>', required: false, options: ['claude', 'other'] },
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
  deepEqual(liveLeaks({ result: { runners: { shared: { total: 2, busy: 0 }, stationName: 'desk' } } }, []), [
    'key stationName has a value',
  ]);
  deepEqual(liveLeaks({ result: { station: { total: 2 } } }, []), []);
  ok(TOKEN_PATTERN.test('x ghp_' + 'a'.repeat(36)));
  ok(TOKEN_PATTERN.test('github_pat_' + 'b'.repeat(40)));
  equal(TOKEN_PATTERN.test('ghost_writer'), false);
});

test('a Runner name inside an Issue title or a job Repository is no leak, but anywhere else it is', () => {
  const name = 'runner-one';
  const message = {
    event: 'snapshot',
    result: {
      repos: [{ repo: 'github.com/taco3064/nibfin-e2e', issues: [{ number: 4, title: `Replace ${name}` }] }],
      runners: { jobs: [{ repo: `o/${name}`, issue: 4, title: `Fix ${name}`, stage: name, provider: 'claude' }] },
    },
  };
  deepEqual(liveLeaks(message, [name]), []);
  deepEqual(liveWorkNames(message).sort(), [`Fix ${name}`, `Replace ${name}`, `o/${name}`]);
  const job = message.result.runners.jobs[0];
  deepEqual(liveLeaks({ result: { runners: { jobs: [{ ...job, host: 'box' }] } } }, [name]), ['key host has a value']);
  for (const other of [
    { result: { runners: { jobs: [{ ...job, note: name }] } } },
    { result: { runners: { jobs: [{ ...job, repo: `github.com/o/${name}` }] } } },
    { result: { title: name } },
    { result: { repo: `o/${name}`, stage: name } },
  ])
    deepEqual(liveLeaks(other, [name]), [`Runner name ${name} appears`], JSON.stringify(other));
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
  const names = ['gh-nibfin', 'nibfin-core', 'nibfin-e2e', 'nibfin-plugin'];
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
  const names = ['nibfin-core', 'gh-nibfin', 'nibfin-e2e', 'nibfin-plugin'];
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
        { repo: 'github.com/taco3064/nibfin-plugin', issues: [{ number: 3 }] },
      ],
      runners: [{ job: { repo: 'taco3064/nibfin-e2e', issues: [{ number: 7 }] } }],
    },
  };
  deepEqual(Object.fromEntries(snapshotOpenIssues(snap, names)), {
    'nibfin-core': [851],
    'gh-nibfin': [557, 558],
    'nibfin-e2e': [1108, 1110],
    'nibfin-plugin': [3],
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

test("fixture F's restore adds missing spec labels, removes extra Nibfin ones and leaves the rest", () => {
  deepEqual(fixtureLabelRestore(FIXTURE_F, ['scope']), { add: ['pause'], remove: [] });
  deepEqual(fixtureLabelRestore(FIXTURE_F, ['scope', 'pause']), { add: [], remove: [] });
  deepEqual(fixtureLabelRestore(FIXTURE_F, ['scope', 'pause', 'bug']), { add: [], remove: [] });
  deepEqual(fixtureLabelRestore(FIXTURE_F, ['scope', 'pause', 'pending', 'bug']), { add: [], remove: ['pending'] });
});

test('a successful restore of fixture F says whether its labels were rewritten', () => {
  equal(fixtureRestoreNote(FIXTURE_F, true), "fixture F's labels were restored to [pause, scope]");
  equal(fixtureRestoreNote(FIXTURE_F, false), "fixture F's labels already matched [pause, scope]");
});

test('a failed restore of fixture F names F, the labels before and after and the error', () => {
  const at = { repo: 'o/r', number: 801 };
  equal(fixtureRestoreProblem(FIXTURE_F, at, ['scope'], ['pause', 'scope', 'bug']), undefined);
  equal(
    fixtureRestoreProblem(FIXTURE_F, at, ['scope'], ['scope']),
    'restoring fixture F (o/r#801) to [pause, scope] after the pause/resume step: labels before [scope], after [scope]',
  );
  equal(
    fixtureRestoreProblem(FIXTURE_F, at, ['scope'], undefined, new Error('HTTP 502')),
    'restoring fixture F (o/r#801) to [pause, scope] after the pause/resume step: labels before [scope], after unread; HTTP 502',
  );
  equal(
    fixtureRestoreProblem(FIXTURE_F, at, undefined, undefined, new Error('HTTP 502')),
    'restoring fixture F (o/r#801) to [pause, scope] after the pause/resume step: labels before unread, after unread; HTTP 502',
  );
});

/** The parts of gh-nibfin's status schema the lights need: the repository view of `status -R --json`. */
const STATUS_SCHEMA = {
  oneOf: [{ $ref: '#/$defs/status.PersonView' }, { $ref: '#/$defs/status.RepoView' }],
  $defs: {
    'status.PersonView': { type: 'object', properties: { host: { $ref: '#/$defs/op.HostReport' } } },
    'status.RepoView': {
      type: 'object',
      properties: {
        host: { $ref: '#/$defs/op.HostReport' },
        latestImage: { $ref: '#/$defs/status.LatestImage' },
        lastJob: { $ref: '#/$defs/status.WorkerRecord' },
        lastJobError: { $ref: '#/$defs/op.Error' },
      },
    },
    'status.LatestImage': {
      type: 'object',
      properties: { ref: { type: 'string' }, error: { $ref: '#/$defs/op.Error' } },
    },
    'status.WorkerRecord': { type: 'object', properties: { stage: { type: 'string' }, result: { type: 'string' } } },
    'op.Error': { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } },
    'op.HostReport': { type: 'object', properties: { nibfinHost: { $ref: '#/$defs/op.NibfinHostReport' } } },
    'op.NibfinHostReport': {
      type: 'object',
      properties: { image: { type: 'string' }, link: { $ref: '#/$defs/op.HostLink' } },
    },
    'op.HostLink': { type: 'object', properties: { state: { type: 'string' }, since: { type: 'string' } } },
  },
};
const REF = 'ghcr.io/taco3064/nibfin@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OLD_REF = REF.replace('0123', 'ffff');
const lightsOf = (doc: unknown, schema: unknown = STATUS_SCHEMA) =>
  expectedLights((path) => schemaHasField(schema, path), doc);
const stateOfLight = (e: { state?: string } | object) => ('state' in e ? e.state : undefined);
const OPTS = { schemaPath: '/w/gh-nibfin/schema/status.schema.json', waitedMs: 10_000 };
const imageLight = (image?: string, latest?: string) =>
  lightsOf({ host: { nibfinHost: { image } }, latestImage: { ref: latest } }).image;
const workerLight = (link?: unknown) => lightsOf({ host: { nibfinHost: { link } } }).worker;
const runLight = (result: string) => lightsOf({ lastJob: { stage: 'shape', result } }).nibfinRun;

test('the image light compares the image nibfin-host runs with the latest one (R9.4)', () => {
  deepEqual(imageLight(REF, REF), {
    fields: [`/host/nibfinHost/image="${REF}"`, `/latestImage/ref="${REF}"`],
    state: 'good',
  });
  equal(stateOfLight(imageLight(OLD_REF, REF)), 'bad');
  equal(stateOfLight(imageLight(undefined, REF)), 'bad', 'the latest image never stands in for the one that runs');
  equal(stateOfLight(imageLight(undefined, undefined)), 'bad');
  equal(stateOfLight(imageLight(REF, undefined)), 'neutral');

  const good = imageLight(REF, REF);
  equal(lightProblem('image', `Image Latest image ${REF}`, good, OPTS), undefined);
  ok(lightProblem('image', 'Image Not the latest image', good, OPTS));
  const old = imageLight(OLD_REF, REF);
  equal(lightProblem('image', 'Image Not the latest image gh nibfin upgrade moves nibfin-host to it', old, OPTS), undefined);
  const p = lightProblem('image', 'Image Latest image', old, OPTS);
  ok(p?.includes('→ bad') && p.includes('"Image Latest image"') && p.includes(OLD_REF), p);
  for (const label of ['Image Unknown nibfin-host names no image', 'Image No local host'])
    equal(lightProblem('image', label, imageLight(undefined, REF), OPTS), undefined, label);
  equal(lightProblem('image', `Image Latest not read ${REF}`, imageLight(REF), OPTS), undefined);
  ok(lightProblem('image', `Image Latest image ${REF}`, imageLight(REF), OPTS), 'an unread latest image never reads as good');
});

test('the Worker connection light is good only for a connected link (R9.4)', () => {
  const good = workerLight({ state: 'connected', since: '2026-12-01T10:00:00Z' });
  equal(stateOfLight(good), 'good');
  for (const link of [{ state: 'connecting' }, { state: 'key-refused' }, undefined])
    equal(stateOfLight(workerLight(link)), 'bad', JSON.stringify(link));
  equal(lightProblem('worker', 'Worker connection Connected since 10:00', good, OPTS), undefined);
  for (const label of ['Not connected', 'Connecting', 'Host key refused', 'The Worker did not answer', 'No Worker found']) {
    equal(lightProblem('worker', `Worker connection ${label}`, workerLight(), OPTS), undefined, label);
    ok(lightProblem('worker', `Worker connection ${label}`, good, OPTS), label);
  }
  equal(
    lightProblem('worker', 'Worker connection Connected', workerLight({ state: 'connecting' }), OPTS),
    'Worker connection: read /host/nibfinHost/link/state="connecting" → bad; the light says "Worker connection Connected"',
  );
});

test('the Nibfin-run light is the result of the latest job (R9.15)', () => {
  equal(stateOfLight(runLight('success')), 'good');
  equal(stateOfLight(runLight('AGENT_RUN_FAILED')), 'bad');
  const error = lightsOf({ lastJobError: { code: 'worker_unreachable', message: 'HTTP 502' } }).nibfinRun;
  equal(stateOfLight(error), 'bad');
  ok(JSON.stringify(error).includes('worker_unreachable'));
  const none = lightsOf({}).nibfinRun;
  equal(stateOfLight(none), 'neutral');

  const failed = 'Nibfin runs The latest job failed shape of #7: AGENT_RUN_FAILED';
  const succeeded = 'Nibfin runs The latest job succeeded shape of #7';
  equal(lightProblem('nibfinRun', succeeded, runLight('success'), OPTS), undefined);
  equal(lightProblem('nibfinRun', failed, runLight('AGENT_RUN_FAILED'), OPTS), undefined);
  ok(lightProblem('nibfinRun', failed, runLight('success'), OPTS));
  equal(lightProblem('nibfinRun', 'Nibfin runs Unknown worker_unreachable: HTTP 502', error, OPTS), undefined);
  equal(lightProblem('nibfinRun', 'Nibfin runs No job in the last 24 hours', none, OPTS), undefined);
  ok(lightProblem('nibfinRun', succeeded, none, OPTS));
  const noResult = lightsOf({ lastJob: { stage: 'shape' } }).nibfinRun;
  ok(lightProblem('nibfinRun', succeeded, noResult, OPTS)?.includes('not judged'));
});

test('a latest job ended ISSUE_CLOSED is a neutral stop, never a failure or a success (R9.76, R4.58)', () => {
  const stopped = runLight('ISSUE_CLOSED');
  equal(stateOfLight(stopped), 'stopped');
  for (const label of [
    'Nibfin runs 已停止：Issue 已關閉',
    'Nibfin runs Stopped: Issue closed shape of #7: ISSUE_CLOSED',
    'Nibfin runs No result to report',
  ])
    equal(lightProblem('nibfinRun', label, stopped, OPTS), undefined, label);
  for (const label of ['The latest job failed', 'The latest job succeeded']) {
    const text = `Nibfin runs ${label}`;
    const p = lightProblem('nibfinRun', text, stopped, OPTS);
    ok(p?.includes('/lastJob/result="ISSUE_CLOSED"') && p.includes('→ stopped') && p.includes(`"${text}"`), p);
  }
  ok(lightProblem('nibfinRun', 'Nibfin runs Reading the last job…', stopped, OPTS)?.includes('not judged'));
  equal(stateOfLight(runLight('PLAN_ISSUE_CLOSED')), 'bad');
});

test('a light whose data changed while the view was read passes when it agrees with either status', () => {
  const [success, fail1] = [runLight('success'), runLight('AGENT_RUN_FAILED')];
  const text = 'Nibfin runs The latest job failed shape of #7: AGENT_RUN_FAILED';
  equal(changingLightProblem('nibfinRun', text, { before: success, after: fail1 }, OPTS), undefined);
  equal(changingLightProblem('nibfinRun', text, { before: fail1, after: success }, OPTS), undefined);
  const both = changingLightProblem('nibfinRun', text, { before: success, after: lightsOf({}).nibfinRun }, OPTS);
  equal(both, undefined, 'a neutral state only must not read as good');
  const p = changingLightProblem('nibfinRun', 'Nibfin runs No job in the last 24 hours', { before: success, after: fail1 }, OPTS);
  ok(p?.startsWith('status before the view: Nibfin run: read /lastJob/result="success"'), p);
  ok(p?.includes('; status after it: Nibfin run: read /lastJob/result="AGENT_RUN_FAILED"'), p);
  const same = changingLightProblem('nibfinRun', text, { before: success, after: success }, OPTS);
  equal(same, lightProblem('nibfinRun', text, success, OPTS));
});

test('a light still loading is never judged good or bad, and the failure quotes its text', () => {
  for (const e of [imageLight(REF, REF), imageLight(OLD_REF, REF), imageLight(REF)]) {
    const p = lightProblem('image', 'Image Reading the host…', e, OPTS);
    ok(p?.startsWith('Image: still loading after 10 s, not judged; read /host/nibfinHost/image='), p);
    ok(p?.includes('"Image Reading the host…"'), p);
  }
  ok(lightProblem('worker', 'Worker connection Reading the Worker…', workerLight(), OPTS)?.includes('still loading'));
  ok(lightProblem('nibfinRun', 'Nibfin runs Reading the last job…', runLight('success'), OPTS)?.includes('still loading'));
  for (const label of [
    'The latest job succeeded',
    'The latest job failed',
    'No job in the last 24 hours',
    'Unknown',
    'Latest image',
    'Not the latest image',
    'Latest not read',
    'No local host',
    'Connected',
    'Not connected',
    'Connecting',
    'Host key refused',
    'The Worker answered',
    'The Worker did not answer',
    'No Worker found',
  ])
    equal(LIGHT_LOADING.test(label), false, label);
});

test('a light whose fields the schema lacks names the missing schema path and is not judged', () => {
  const schema = structuredClone(STATUS_SCHEMA) as typeof STATUS_SCHEMA;
  delete (schema.$defs['op.HostLink'].properties as Record<string, unknown>).state;
  const e = lightsOf({ host: { nibfinHost: { image: REF, link: { state: 'connected' } } }, latestImage: { ref: REF } }, schema);
  deepEqual(e.worker, { missing: ['/host/nibfinHost/link/state'] });
  equal(stateOfLight(e.image), 'good');
  equal(
    lightProblem('worker', 'Worker connection Connected', e.worker, OPTS),
    'Worker connection: /w/gh-nibfin/schema/status.schema.json defines no /host/nibfinHost/link/state; R9.4 cannot be judged for this light',
  );
});

test('the finished jobs of an Issue come from its status entry, and an unread or missing entry is named (R9.2)', () => {
  const job = (stage: string, result?: string) => ({ stage, state: result ? 'done' : 'running', result, startedAt: 'x' });
  const doc = {
    issues: [
      { number: 1, jobs: [job('route', 'success'), job('shape', 'AGENT_RUN_FAILED'), job('deliver')] },
      { number: 2, jobsError: { code: 'worker_unreachable', message: 'HTTP 502' } },
      { number: 3 },
    ],
  };
  deepEqual(listedJobs(doc, 1), {
    jobs: [
      { stage: 'route', result: 'success' },
      { stage: 'shape', result: 'AGENT_RUN_FAILED' },
    ],
  });
  deepEqual(listedJobs(doc, 2), { jobs: [], problem: 'its jobs could not be read in full: worker_unreachable: HTTP 502' });
  deepEqual(listedJobs(doc, 3), { jobs: [] });
  deepEqual(listedJobs(doc, 4), { jobs: [], problem: 'the Issue is not listed' });
  equal(
    listedJobs({ issues: null, issuesError: { code: 'x', message: 'y' } }, 1).problem,
    'the Issue is not listed (x: y)',
  );
});

test('each finished job needs a run row of its own, without any link (R9.2, R4.59)', () => {
  const route = { stage: 'route', result: 'success' };
  const shape = { stage: 'shape', result: 'AGENT_RUN_FAILED' };
  const rows = [
    'shape · AGENT_RUN_FAILED · on host Conclusion: failure 1 Dec 2026, 10:05 o/r',
    'route · success · on host Conclusion: success 1 Dec 2026, 10:00 o/r',
  ];
  deepEqual(runRowsMissing([route, shape], rows), []);
  deepEqual(runRowsMissing([route, route], rows), [route]);
  deepEqual(runRowsMissing([{ stage: 'shape', result: 'success' }], rows), [{ stage: 'shape', result: 'success' }]);
  deepEqual(runRowsMissing([route], []), [route]);
});

test('a finished ISSUE_CLOSED job is found by its stage with the code or the stopped wording (R9.2, R9.76)', () => {
  const stopped = { stage: 'shape', result: 'ISSUE_CLOSED' };
  for (const row of [
    'shape · ISSUE_CLOSED · on host 1 Dec 2026, 10:05 o/r',
    'shape 已停止：Issue 已關閉 on host',
    'shape Stopped: Issue closed on host',
  ])
    deepEqual(runRowsMissing([stopped], [row]), [], row);
  for (const row of [
    'deliver 已停止：Issue 已關閉 on host',
    'shape · on host 1 Dec 2026, 10:05 o/r',
    'shape Stopped on host',
    'shape · PLAN_ISSUE_CLOSED · on host',
  ])
    deepEqual(runRowsMissing([stopped], [row]), [stopped], row);
  const other = { stage: 'shape', result: 'AGENT_RUN_FAILED' };
  deepEqual(runRowsMissing([other], ['shape Stopped: Issue closed']), [other]);
  deepEqual(runRowsMissing([stopped, stopped], ['shape Stopped: Issue closed']), [stopped]);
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

const partialLine = JSON.stringify({ event: 'partial', result: { latestImage: {} }, loading: ['latestImage'] });
const resultLine = (result: unknown) => JSON.stringify({ event: 'result', result });
const errorLine = (result?: unknown) =>
  JSON.stringify({ event: 'error', error: { code: 'REGISTRY_DOWN', message: 'no answer' }, result });

test('servedStatus reads the final line of a status read (R9.4, R5.47)', () => {
  const doc = { latestImage: { ref: REF } };
  deepEqual(servedStatus([partialLine, resultLine(doc)].join('\n')), { doc });
  const withResult = servedStatus([partialLine, errorLine(doc)].join('\n'));
  ok('unreadable' in withResult && withResult.unreadable.includes('REGISTRY_DOWN: no answer'));
  ok('unreadable' in servedStatus(errorLine()));
  ok('unreadable' in servedStatus(partialLine));
  ok('unreadable' in servedStatus(''));
  deepEqual(servedStatus(['{"event":"res', resultLine(doc)].join('\n')), { doc });
});

test('drawnRead picks the last read that ended in a result (R9.4)', () => {
  const [a, b] = [{ doc: { n: 1 } }, { doc: { n: 2 } }];
  deepEqual(drawnRead([a, b]), { doc: b.doc, skipped: [] });
  deepEqual(drawnRead([a, { unreadable: 'HTTP 500' }]), { doc: a.doc, skipped: ['HTTP 500'] });
  const none = drawnRead([{ unreadable: 'x' }, { unreadable: 'y' }]);
  ok('unreadable' in none && none.unreadable.includes('x') && none.unreadable.includes('y'));
  ok('unreadable' in drawnRead([]));
});

test('servedImageProblem tells a failed latest-image read from a wrong Image light (R9.4, R5.47, R1.14)', () => {
  const status = (latest?: string) => {
    const e = imageLight(REF, latest);
    return { before: e, after: e };
  };
  const o = { ...OPTS, hasField: (path: string[]) => schemaHasField(STATUS_SCHEMA, path) };
  const served = (latestImage: unknown) =>
    drawnRead([{ doc: { host: { nibfinHost: { image: REF } }, latestImage } }]);
  const said = 'Image Latest not read';
  const ok4 = 'Image Latest image';

  equal(servedImageProblem(ok4, { unreadable: 'never needed' }, status(REF), o), undefined);

  const run = servedImageProblem(said, served({ error: { code: 'REGISTRY_DOWN', message: 'no answer' } }), status(REF), o);
  ok(run && 'runState' in run && ['REGISTRY_DOWN', 'no answer', '"Image Latest not read"'].every((t) => run.runState.includes(t)));

  const wrong = servedImageProblem(said, served({ ref: REF }), status(REF), o);
  ok(wrong && 'rule' in wrong);
  for (const t of ['/host/nibfinHost/image=', '/latestImage/ref=', '/latestImage/error=absent', 'Latest not read'])
    ok(wrong.rule.includes(t), t);

  const unread = servedImageProblem(said, { unreadable: 'ended with REGISTRY_DOWN: no answer' }, status(REF), o);
  ok(unread && 'rule' in unread && unread.rule.includes('served data could not be read') && unread.rule.includes('REGISTRY_DOWN'));

  // the served read itself had no latest image, so a light that does not claim the latest image agrees with it
  equal(servedImageProblem(said, served({}), status(REF), o), undefined);

  const bad = servedImageProblem('Image Not the latest image', served({ error: { code: 'E', message: 'm' } }), status(REF), o);
  ok(bad && 'rule' in bad);

  const later = servedImageProblem(
    said,
    { doc: { host: { nibfinHost: { image: REF } }, latestImage: { error: { code: 'E', message: 'm' } } }, skipped: ['HTTP 500'] },
    status(REF),
    o,
  );
  ok(later && 'runState' in later && later.runState.includes('HTTP 500'));
  const laterRule = servedImageProblem(said, { doc: { latestImage: { ref: REF }, host: { nibfinHost: { image: REF } } }, skipped: ['HTTP 500'] }, status(REF), o);
  ok(laterRule && 'rule' in laterRule && laterRule.rule.includes('HTTP 500'));
});

test('failedAnswer names the status and the error code and message, never the raw body (R9.4, R1.14)', () => {
  const got = failedAnswer(502, '{"error":{"code":"upstream","message":"gone"}}');
  ok(got.includes('HTTP 502') && got.includes('upstream') && got.includes('gone'));
  const raw = failedAnswer(500, '<html>secret body</html>');
  ok(raw.includes('HTTP 500') && !raw.includes('secret'));
});

test('drawnRead names the repository when the page sent no read (R9.4, R1.14)', () => {
  const none = drawnRead([], 'o/r');
  ok('unreadable' in none && none.unreadable.includes('o/r'));
});

const PAUSABLE: PauseView = { present: true, text: 'june-shoal Pause', pauseControls: 1, resumeControls: 0 };
const RESUMABLE: PauseView = { present: true, text: 'june-shoal Paused Resume', pauseControls: 0, resumeControls: 1 };
const DIRECTIONS = [
  { direction: 'pause', before: PAUSABLE, changed: RESUMABLE },
  { direction: 'resume', before: RESUMABLE, changed: PAUSABLE },
] as const;

function toggleReads(d: (typeof DIRECTIONS)[number], over: Partial<ToggleMissReads> = {}): ToggleMissReads {
  return {
    direction: d.direction,
    windowMs: 60_000,
    github: { ok: true, value: { labels: ['scope'], readAt: '2026-12-09T10:01:00.000Z' } },
    click: { at: '2026-12-09T10:00:00.000Z' },
    before: { ok: true, value: d.before },
    after: { ok: true, value: d.before },
    replaced: { ok: true, value: false },
    dialogs: { ok: true, value: [] },
    status: [],
    ...over,
  };
}

test('toggleMissDiagnosis: the click and F\'s element alone name where the change was lost', () => {
  for (const d of DIRECTIONS) {
    const failed = toggleMissDiagnosis(toggleReads(d, { click: { error: 'element is not enabled' } }));
    equal(failed.verdict, 'click-failed');
    ok(failed.text.includes('click: failed (element is not enabled)'), failed.text);

    const shown = toggleMissDiagnosis(toggleReads(d, { after: { ok: true, value: d.changed } }));
    equal(shown.verdict, 'shown-not-written');
    ok(shown.text.includes('route to gh-nibfin'), shown.text);
    ok(shown.text.includes('GitHub labels: [scope] read at 2026-12-09T10:01:00.000Z'), shown.text);
    ok(shown.text.includes('click: at 2026-12-09T10:00:00.000Z'), shown.text);
    ok(shown.text.includes(`F before the click: ${describePauseView(d.before)}`), shown.text);
    ok(shown.text.includes(`F after the window: ${describePauseView(d.changed)}`), shown.text);
    ok(shown.text.includes('no dialog open'), shown.text);
    ok(shown.text.includes('status shown (quoted as status text, not a verdict): none'), shown.text);

    equal(toggleMissDiagnosis(toggleReads(d)).verdict, 'not-shown');
    const unread = toggleMissDiagnosis(toggleReads(d, { after: { ok: false, error: 'page closed' } }));
    equal(unread.verdict, 'unreadable');
    ok(unread.text.includes('F after the window: unreadable (page closed)'), unread.text);
  }
});

test('toggleMissDiagnosis: a dialog allowed by R9.21 is quoted after the verdict and never decides it', () => {
  const progress = 'Resuming… failed: E_GITHUB_403 retry after granting triage';
  for (const d of DIRECTIONS) {
    for (const [after, verdict] of [
      [d.changed, 'shown-not-written'],
      [d.before, 'not-shown'],
    ] as const) {
      const r = toggleMissDiagnosis(
        toggleReads(d, { after: { ok: true, value: after }, dialogs: { ok: true, value: [progress] } }),
      );
      equal(r.verdict, verdict);
      ok(
        r.text.includes(
          ` — dialog shown after the click (R9.21 allows a progress/read-back dialog without a confirmation step): "${progress}"; GitHub labels`,
        ),
        r.text,
      );
    }
  }
});

test('toggleMissDiagnosis: status text, dialog reads and the clicked control never change the verdict', () => {
  for (const d of DIRECTIONS) {
    for (const [after, verdict] of [
      [d.changed, 'shown-not-written'],
      [d.before, 'not-shown'],
    ] as const) {
      const at = { after: { ok: true, value: after } } as const;
      for (const status of ['Refresh failed: X', 'Refreshing…']) {
        const r = toggleMissDiagnosis(toggleReads(d, { ...at, status: [status] }));
        equal(r.verdict, verdict);
        ok(r.text.includes(`status shown (quoted as status text, not a verdict): "${status}"`), r.text);
      }
      for (const [replaced, line] of [
        [{ ok: true, value: true }, 'replaced after the click'],
        [{ ok: true, value: false }, 'still in the document'],
        [{ ok: false, error: 'detached' }, 'unknown (detached)'],
      ] as const) {
        const r = toggleMissDiagnosis(toggleReads(d, { ...at, replaced }));
        equal(r.verdict, verdict);
        ok(r.text.includes(`clicked control: ${line}`), r.text);
      }
      const r = toggleMissDiagnosis(
        toggleReads(d, { ...at, dialogs: { ok: false, error: 'timeout' }, status: undefined }),
      );
      equal(r.verdict, verdict);
      ok(r.text.includes('dialogs unreadable (timeout)'), r.text);
      ok(r.text.includes('not a verdict): unreadable'), r.text);
    }
  }
});

test('withNote appends a note to a passed or failed reason and keeps the status', () => {
  const c = new Check();
  const passed = c.outcome('all held');
  equal(withNote(passed, undefined), passed);
  deepEqual(withNote(passed, 'x was not exercised'), { status: 'passed', reason: 'all held; note: x was not exercised' });
  c.fail('R5.36', 'broke');
  deepEqual(withNote(c.outcome('all held'), 'n'), {
    status: 'failed',
    reason: 'R5.36: broke; note: n',
    failedRules: ['R5.36'],
  });
});
