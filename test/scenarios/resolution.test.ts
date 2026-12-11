import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import type { Comment } from '../../scenarios/lib/analysis.ts';
import {
  briefRecord,
  classIn,
  isFinishedRecord,
  labelAddedAt,
  optionLines,
  RESOLUTION_ISSUES,
  resolutionGate,
  resolutionRecord,
  resolutionRecords,
} from '../../scenarios/lib/resolution.ts';
import { DECISION_OPTIONS } from '../../scenarios/dashboard/decision.ts';
import { routes } from './fake.ts';

const PENDING_AT = Date.parse('2026-11-27T10:00:00Z');
let nextId = 1;
const comment = (body: string, created: string, updated = created): Comment => ({
  id: nextId++,
  body,
  created_at: created,
  updated_at: updated,
  user: { login: 'nibfin-bot' },
  html_url: `https://github.com/o/exec/issues/1#issuecomment-${nextId}`,
});

const delivered = { state: 'closed', labels: [{ name: 'delivered' }] };

test('the resolution gate is waiting and names the delivering Issues not closed with delivered', async () => {
  const table: Record<string, object> = {};
  for (const [repo, n] of RESOLUTION_ISSUES.dashboard) table[`GET /repos/${repo}/issues/${n}`] = delivered;
  table['GET /repos/taco3064/nibfin-core/issues/778'] = { state: 'open', labels: [{ name: 'scope' }] };
  table['GET /repos/taco3064/gh-nibfin/issues/508'] = { state: 'closed', labels: [] };
  deepEqual(await resolutionGate(routes(table).github, 'stage'), {
    status: 'waiting',
    reason:
      'the pending resolution stage (R4.40–R4.52) is not delivered yet: taco3064/nibfin-core#778, taco3064/gh-nibfin#508 not closed with delivered',
  });
  table['GET /repos/taco3064/nibfin-core/issues/778'] = delivered;
  table['GET /repos/taco3064/gh-nibfin/issues/508'] = delivered;
  equal(await resolutionGate(routes(table).github, 'stage'), undefined);
  equal(await resolutionGate(routes(table).github, 'dashboard'), undefined);
  table['GET /repos/taco3064/gh-nibfin/issues/509'] = { state: 'open', labels: [] };
  equal(await resolutionGate(routes(table).github, 'stage'), undefined);
  match(
    (await resolutionGate(routes(table).github, 'dashboard'))?.reason ?? '',
    /Dashboard .*gh-nibfin#509 not closed with delivered/,
  );
});

test('the resolution gate is waiting when no delivering Issue is listed, and a read error is never waiting', async () => {
  deepEqual(await resolutionGate(routes({}).github, 'stage', { stage: [], dashboard: [] }), {
    status: 'waiting',
    reason: 'the pending resolution stage (R4.40–R4.52) is not delivered yet: no delivering product Issue is listed',
  });
  await rejects(resolutionGate(routes({}).github, 'stage'));
});

test('the decision group waits on the amended R4.51 delivery and opens when all are delivered', async () => {
  const table: Record<string, object> = {};
  for (const [repo, n] of RESOLUTION_ISSUES.decision) table[`GET /repos/${repo}/issues/${n}`] = delivered;
  table['GET /repos/taco3064/nibfin-core/issues/810'] = { state: 'open', labels: [{ name: 'scope' }] };
  match(
    (await resolutionGate(routes(table).github, 'decision'))?.reason ?? '',
    /amended decision reading of R4\.51 .*taco3064\/nibfin-core#810 not closed with delivered$/,
  );
  equal(await resolutionGate(routes(table).github, 'stage'), undefined);
  table['GET /repos/taco3064/nibfin-core/issues/810'] = delivered;
  equal(await resolutionGate(routes(table).github, 'decision'), undefined);
  equal((await resolutionGate(routes({}).github, 'decision', { stage: [] }))?.status, 'waiting');
});

test('the time pending was added is its latest labeled event', () => {
  const events = [
    { event: 'labeled', created_at: '2026-11-27T09:00:00Z', label: { name: 'pending' } },
    { event: 'unlabeled', created_at: '2026-11-27T09:30:00Z', label: { name: 'pending' } },
    { event: 'labeled', created_at: '2026-11-27T10:00:00Z', label: { name: 'scope' } },
    { event: 'labeled', created_at: '2026-11-27T10:00:00Z', label: { name: 'pending' } },
  ];
  equal(labelAddedAt(events, 'pending'), PENDING_AT);
  equal(labelAddedAt(events.slice(1, 3), 'pending'), undefined);
});

const ZH = `<!-- nibfin:repair -->
## 排除紀錄

**分類**：維運或人為操作
**原因**：.nibfin/settings.json 的 tools 欄位不是陣列，Core 拒絕執行 Job。
**依據**：pending 留言的原因 code config-invalid。
**已做的處理**：無。

### 後續建議
1. 修正 \`.nibfin/settings.json\`，把 \`tools\` 改成陣列。
2. 執行 \`gh nibfin doctor\` 確認設定。
3. 移除 \`pending\`。
`;

const EN = `<!-- nibfin:repair -->
**Category:** Product decision
**Reason:** the Issue asks for two behaviours that cannot both hold.
**Basis:** the Shape review.

**Options**
1. Keep the old flag; the Issue drops part B.
2. Replace the flag (recommended); the Issue's Expected outcome changes.
3. Ship both behind a setting.

Reply with the option number.
`;

test('the record reader finds the record after pending and ignores the pending comment, unmarked comments and older records', () => {
  const pending = comment(
    '<!-- nibfin:pending -->\nThe Job failed: .nibfin/settings.json is invalid (維運或人為操作).',
    '2026-11-27T09:59:58Z',
    '2026-11-27T10:00:05Z',
  );
  const plain = comment('分類：產品決策 — a person typing', '2026-11-27T10:01:00Z');
  const old = comment('<!-- nibfin:repair -->\n分類：外部暫時性問題', '2026-11-27T09:00:00Z');
  const record = comment(ZH, '2026-11-27T10:02:00Z');
  const cs = [pending, plain, old, record];
  deepEqual(
    resolutionRecords(cs, PENDING_AT).map((x) => x.id),
    [record.id],
  );
  const r = resolutionRecord(cs, PENDING_AT);
  equal(r?.id, record.id);
  equal(r?.key, 'repair');
  equal(resolutionRecord([pending, plain, old], PENDING_AT), undefined);
});

test('an older record updated after pending counts, and a marked comment naming a class counts without the repair key', () => {
  const updated = comment(
    '<!-- nibfin:repair -->\n分類：外部暫時性問題\n原因：GitHub 回 502。',
    '2026-11-27T09:00:00Z',
    '2026-11-27T10:03:00Z',
  );
  equal(resolutionRecord([updated], PENDING_AT)?.class, 'external-temporary');
  const other = comment(
    '<!-- nibfin:resolution -->\nClass: operations or manual action\nCause: the config is invalid.',
    '2026-11-27T10:04:00Z',
  );
  deepEqual(
    resolutionRecords([updated, other], PENDING_AT).map((x) => x.id),
    [updated.id, other.id],
  );
  equal(resolutionRecord([updated, other], PENDING_AT)?.class, 'operations-or-manual');
  const unrelated = comment('<!-- nibfin:shape -->\n## Goal\nAdd a flag.', '2026-11-27T10:05:00Z');
  equal(resolutionRecords([unrelated], PENDING_AT).length, 0);
});

test('a Chinese record gives its class, cause and next steps; numbered next steps are not options', () => {
  const r = resolutionRecord([comment(ZH, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(r?.classLabel, '維運或人為操作');
  equal(r?.class, 'operations-or-manual');
  equal(r?.cause, '.nibfin/settings.json 的 tools 欄位不是陣列，Core 拒絕執行 Job。');
  deepEqual(r?.options, []);
  equal(r?.recommended, undefined);
  equal(r?.nextSteps, true);
});

test('an English record gives its class, cause and numbered options with the recommended one', () => {
  const r = resolutionRecord([comment(EN, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(r?.class, 'product-decision');
  equal(r?.cause, 'the Issue asks for two behaviours that cannot both hold.');
  deepEqual(
    r?.options.map((o) => [o.n, o.recommended]),
    [
      [1, false],
      [2, true],
      [3, false],
    ],
  );
  equal(r?.recommended, 2);
  equal(r?.nextSteps, false);
});

test('options written as 選項 N, headings on their own line, and English next steps', () => {
  const zh = `<!-- nibfin:repair -->
## 分類
產品決策

## 原因
兩個需求互相矛盾。

- 選項 1：保留舊行為。
- 選項 2（建議）：改成新行為。
`;
  const r = resolutionRecord([comment(zh, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(r?.class, 'product-decision');
  equal(r?.cause, '兩個需求互相矛盾。');
  deepEqual(
    r?.options.map((o) => o.n),
    [1, 2],
  );
  equal(r?.recommended, 2);
  const en = `<!-- nibfin:repair -->
Classification: Nibfin's own flow error
Cause: the rerun failed again.

Next steps:
1. Report this run to Nibfin.
`;
  const e = resolutionRecord([comment(en, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(e?.class, 'nibfin-flow-error');
  equal(e?.nextSteps, true);
  deepEqual(e?.options, []);
  const bare = resolutionRecord(
    [comment('<!-- nibfin:repair -->\nSomething happened.', '2026-11-27T10:02:00Z')],
    PENDING_AT,
  );
  equal(bare?.class, undefined);
  equal(bare?.cause, undefined);
  equal(bare?.nextSteps, false);
});

test('an unknown class keeps its label and gives no class', () => {
  const r = resolutionRecord(
    [comment('<!-- nibfin:repair -->\n分類：其他\n原因：不明。', '2026-11-27T10:02:00Z')],
    PENDING_AT,
  );
  equal(r?.classLabel, '其他');
  equal(r?.class, undefined);
});

test('briefRecord drops markers, hides token-shaped strings and caps the length', () => {
  const token = 'ghp_' + 'a'.repeat(36);
  const b = briefRecord(`<!-- nibfin:repair -->\n分類：維運或人為操作\n\nuse ${token} now ${'x'.repeat(400)}`);
  equal(b.includes(token), false);
  equal(b.includes('nibfin:repair'), false);
  match(b, /^分類：維運或人為操作 use <token> now x+…$/);
  equal(b.length, 301);
});

test('the unfinished record the repair stage writes first is a record but not finished; a classed one is', () => {
  const unfinished = resolutionRecord(
    [
      comment(
        "<!-- nibfin:repair -->\nCategory: being classified\nReason: Nibfin's repair agent is looking at this stop",
        '2026-11-27T10:02:00Z',
      ),
    ],
    PENDING_AT,
  );
  equal(unfinished?.classLabel, 'being classified');
  equal(unfinished?.class, undefined);
  equal(unfinished && isFinishedRecord(unfinished), false);
  const oneLine = resolutionRecord(
    [
      comment(
        "<!-- nibfin:repair -->\nCategory: being classified - Reason: Nibfin's repair agent is looking at this stop",
        '2026-11-27T10:02:00Z',
      ),
    ],
    PENDING_AT,
  );
  equal(oneLine && isFinishedRecord(oneLine), false);
  for (const body of [ZH, EN]) {
    const r = resolutionRecord([comment(body, '2026-11-27T10:02:00Z')], PENDING_AT);
    equal(r && isFinishedRecord(r), true);
  }
});

test("Core's category line 'D, Issue correction' parses as the Issue 規格需修正 class", () => {
  const core = `<!-- nibfin:repair -->
**Category:** D, Issue correction
**Reason:** the Issue names a file that does not exist.
**Basis:** the Shape stage's failure.
**Handling:** corrected the Issue body and removed \`pending\`.
`;
  const r = resolutionRecord([comment(core, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(r?.classLabel, 'D, Issue correction');
  equal(r?.class, 'issue-correction');
  equal(classIn('The repair stage sorted this stop as an Issue correction.'), 'issue-correction');
  equal(classIn('issue-corrections'), 'issue-correction');
  equal(classIn('Issue Corrections were made.'), 'issue-correction');
});

test('every wording the Issue 規格需修正 class accepted before still matches', () => {
  for (const text of [
    '規格需修正',
    'Issue 規格需修正',
    'issue spec needs fix',
    'issue text correction',
    'issue body amendment',
    'specification fix',
    'spec correction',
    'issue-correction',
  ])
    equal(classIn(text), 'issue-correction', text);
});

test('a record of another class that mentions an Issue correction keeps its own class', () => {
  const others: [string, string][] = [
    ['A, External temporary', 'external-temporary'],
    ['B, Unrelated flaky test', 'unrelated-flaky-test'],
    ["C, Nibfin's own flow error", 'nibfin-flow-error'],
    ['E, Product decision', 'product-decision'],
    ['F, Operations or manual action', 'operations-or-manual'],
    ['External temporary', 'external-temporary'],
    ['Product decision', 'product-decision'],
    ['外部暫時性問題', 'external-temporary'],
    ['與該 Issue 無關的偶發測試失敗', 'unrelated-flaky-test'],
    ['Nibfin 自身的流程錯誤', 'nibfin-flow-error'],
    ['產品決策', 'product-decision'],
    ['維運或人為操作', 'operations-or-manual'],
  ];
  for (const [label, id] of others) {
    const body = `<!-- nibfin:repair -->
**Category:** ${label}
**Reason:** No Issue correction is needed.
**Handling:** none; the Issue correction route does not apply.
`;
    const r = resolutionRecord([comment(body, '2026-11-27T10:02:00Z')], PENDING_AT);
    equal(r?.classLabel, label);
    equal(r?.class, id, label);
  }
  equal(classIn('This is a product decision. No Issue correction is needed.'), 'product-decision');
  equal(classIn('外部暫時性問題：GitHub 回 502，不需要 Issue correction。'), 'external-temporary');
  equal(classIn('The test was corrected; nothing else changed.'), undefined);
});

/** A product-decision record in the form Core's repair record writes for the fixture's options. */
const CORE_OPTIONS = [
  '<!-- nibfin:repair -->',
  '- Category: E, Product decision',
  '- Reason: How exact halves round is an open product decision the Owner has not made.',
  "- Evidence: the Shape stage's blocked result.",
  '- Done: nothing; the Issue keeps pending.',
  '- Advice: choose one of the options below.',
  '',
  '### Options',
  '',
  ...DECISION_OPTIONS.flatMap((o, i) => [
    `${i + 1}. **${o.title}**${o.recommended ? ' (recommended)' : ''}`,
    `   ${o.consequence}`,
    `   Issue change: ${o.issueChange}`,
  ]),
].join('\n');

test("Core's options record for the fixture reads as its 2 options, option 1 recommended; consequence lines are not options", () => {
  const r = resolutionRecord([comment(CORE_OPTIONS, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(r?.class, 'product-decision');
  deepEqual(
    r?.options.map((o) => [o.n, o.recommended]),
    [
      [1, true],
      [2, false],
    ],
  );
  equal(r?.recommended, 1);
  equal(r?.options[0]?.line, '1. **Round exact halves away from zero** (recommended)');
  // Unindented, a "2.5 becomes …" consequence is still not option 2.
  const flat = resolutionRecord([comment(CORE_OPTIONS.replace(/\n {3}/g, '\n'), '2026-11-27T10:02:00Z')], PENDING_AT);
  deepEqual(
    flat?.options.map((o) => o.n),
    [1, 2],
  );
  equal(flat?.recommended, 1);
});

test('numbered sub-lines, Option N references, repeated numbers and a later numbered list are not options', () => {
  const body = [
    '<!-- nibfin:repair -->',
    '**Category:** Product decision',
    '**Reason:** two rules are possible.',
    '',
    '**Options**',
    '1. Keep the old rule (recommended)',
    '   1. sums keep their bias',
    '   2.5 stays 3',
    '   Option 2: is the other one',
    '\t3. a tab-indented step',
    '2. Use the new rule',
    '  - Option 3 would be a third rule',
    '1. Keep the old rule, said again',
    'Option 2 is cheaper to ship.',
    '',
    'Think it over before you reply.',
    '',
    '3. Reply on the Issue',
    '4. Wait for Shape',
  ].join('\n');
  const r = resolutionRecord([comment(body, '2026-11-27T10:02:00Z')], PENDING_AT);
  deepEqual(
    r?.options.map((o) => [o.n, o.text, o.recommended]),
    [
      [1, 'Keep the old rule (recommended)', true],
      [2, 'Use the new rule', false],
    ],
  );
  equal(r?.recommended, 1);
});

test('optionLines quotes the lines read as options, capped and with secrets hidden', () => {
  const r = resolutionRecord([comment(CORE_OPTIONS, '2026-11-27T10:02:00Z')], PENDING_AT);
  equal(
    r && optionLines(r),
    '"1. **Round exact halves away from zero** (recommended)", "2. **Round exact halves to the nearest even integer**"',
  );
  const token = 'ghp_' + 'a'.repeat(36);
  const long = resolutionRecord(
    [comment(`<!-- nibfin:repair -->\n### Options\n1. use ${token} ${'x'.repeat(200)}`, '2026-11-27T10:02:00Z')],
    PENDING_AT,
  );
  const q = long ? optionLines(long) : '';
  equal(q.includes(token), false);
  match(q, /^"1\. use <token> x+…"$/);
  equal(q.length, 83);
  equal(optionLines({ options: [] }), 'none');
});
