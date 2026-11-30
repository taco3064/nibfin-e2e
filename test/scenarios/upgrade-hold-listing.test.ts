import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { HOLD_PATH } from '../../scenarios/lib/hold.ts';
import { HOLD_LISTING, holdListingReason, waitForDeletedHold } from '../../scenarios/management/upgrade.ts';
import { clock, context, routes } from './fake.ts';

const LIST = 'GET /repos/o/exec/actions/workflows';
const issue = { path: '.github/workflows/nibfin-issue.yml', state: 'active' };
const listing = (workflows: { path: string; state: string }[]) => ({ total_count: workflows.length, workflows });

test('the deleted hold listed on the first read counts as listed, whatever its state', async () => {
  const f = routes({ [LIST]: listing([issue, { path: HOLD_PATH, state: 'deleted' }]) });
  const ctx = context(f.github);
  deepEqual(await waitForDeletedHold(ctx.github, ctx.sandbox.execution, clock()), { listed: true });
  equal(f.calls.filter((c) => c.startsWith(LIST)).length, 1);
});

test('the deleted hold listed only on a later read, before the deadline, still counts as listed', async () => {
  let reads = 0;
  const f = routes({
    [LIST]: () => listing(++reads < 4 ? [issue] : [issue, { path: HOLD_PATH, state: 'active' }]),
  });
  const t = clock();
  const start = t.now();
  deepEqual(await waitForDeletedHold(f.github, 'o/exec', t), { listed: true });
  equal(reads, 4);
  ok(t.now() - start < HOLD_LISTING.deadlineMs);
});

test('a hold never listed within the deadline gives a reason naming the deadline, paths and states, capped', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ path: `.github/workflows/w${i}.yml`, state: 'active' }));
  let reads = 0;
  const f = routes({ [LIST]: () => (++reads, listing(many)) });
  const t = clock();
  const start = t.now();
  const r = await waitForDeletedHold(f.github, 'o/exec', t);
  equal(r.listed, false);
  const reason = r.listed ? '' : r.reason;
  equal(t.now() - start, HOLD_LISTING.deadlineMs);
  equal(reads, HOLD_LISTING.deadlineMs / HOLD_LISTING.intervalMs + 1);
  match(reason, new RegExp(`^GitHub did not list the deleted ${HOLD_PATH.replace(/\./g, '\\.')} within 120 s `));
  match(reason, /\.github\/workflows\/w0\.yml \(active\), /);
  match(reason, /w9\.yml \(active\) … and 2 more$/);
  ok(!reason.includes('w10.yml'));
});

test('the reason states an empty listing and a short listing in full', () => {
  match(holdListingReason([]), /; the last listing had no workflows$/);
  equal(
    holdListingReason([issue, { path: 'x.yml', state: 'disabled_manually' }], 60_000),
    `GitHub did not list the deleted ${HOLD_PATH} within 60 s after its removal from main; the last listing had .github/workflows/nibfin-issue.yml (active), x.yml (disabled_manually)`,
  );
});

test('when every read fails, the reason names the last read error', async () => {
  const f = routes({ [LIST]: { status: 502, data: { message: 'upstream gone' } } });
  const r = await waitForDeletedHold(f.github, 'o/exec', clock());
  equal(r.listed, false);
  match(r.listed ? '' : r.reason, /within 120 s after its removal from main; the last read failed: .*502/);
});

test('an aborted run ends the wait with the abort reason instead of a not-listed result', async () => {
  const ac = new AbortController();
  let reads = 0;
  const f = routes({
    [LIST]: () => {
      if (++reads === 2) ac.abort(new Error('run aborted'));
      return listing([issue]);
    },
  });
  await rejects(waitForDeletedHold(f.github, 'o/exec', { ...clock(), signal: ac.signal }), /run aborted/);
});
