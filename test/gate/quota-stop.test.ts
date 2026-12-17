import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { quotaReason, readQuotaStop } from '../../src/gate/quota-stop.ts';

test('readQuotaStop: absent, well formed and malformed (Proposal R8.40)', () => {
  equal(readQuotaStop('{}'), undefined);
  equal(readQuotaStop('[]'), undefined);
  deepEqual(readQuotaStop(JSON.stringify({ quotaStop: { where: 'GET /x', recovery: 'at 00:00 UTC', other: 1 } })), {
    where: 'GET /x',
    recovery: 'at 00:00 UTC',
  });
  for (const bad of [null, 'x', [], {}, { where: 'a' }, { where: 1, recovery: 'b' }, { where: 'a', recovery: 2 }]) {
    const read = readQuotaStop(JSON.stringify({ quotaStop: bad }));
    match((read as { error: string }).error, /quotaStop must be/, JSON.stringify(bad));
  }
  match((readQuotaStop('{') as { error: string }).error, /unreadable result/);
});

test('quotaReason names the recovery time, where and which platform, and caps long text', () => {
  equal(
    quotaReason([{ platform: 'linux', where: 'gh nibfin run', recovery: 'at 2026-12-18T00:00:00Z' }]),
    'the Cloudflare quota is used up; it recovers at 2026-12-18T00:00:00Z (reported by gh nibfin run on linux)',
  );
  const two = quotaReason([
    { platform: 'linux', where: 'a', recovery: 'r1' },
    { platform: 'windows', where: 'b', recovery: 'r2' },
  ]);
  match(two, /r1 \(reported by a on linux\); the Cloudflare quota is used up; it recovers r2 \(reported by b on windows\)/);
  equal(quotaReason([{ platform: 'linux', where: 'w', recovery: 'x'.repeat(1000) }]).length < 400, true);
});
