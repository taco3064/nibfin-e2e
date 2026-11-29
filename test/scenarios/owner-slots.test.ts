// The gap check behind restoring the Owner's Runner slots claude-1 … claude-N: a slot is
// missing, offline, or crowded out by registrations outside the slots (Proposal R1.14 names them).
import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { gapText, slotGaps } from '../../scenarios/lib/runners.ts';

const reg = (name: string, status = 'online', busy = false) => ({ name, status, busy });

test('exactly claude-1 … claude-N, all online (busy or not), is no gap', () => {
  equal(slotGaps([reg('h-1-claude-2', 'online', true), reg('h-1-claude-1')], 2), undefined);
});

test('a missing slot, an offline slot, a slot outside the count and a second registration are each named', () => {
  const gaps = slotGaps(
    [reg('h-1-claude-2', 'offline'), reg('h-1-claude-3'), reg('h-1-claude-4'), reg('other-claude-4'), reg('peer-1')],
    4,
  );
  deepEqual(gaps, {
    missing: ['claude-1'],
    offline: [{ slot: 'claude-2', name: 'h-1-claude-2', status: 'offline' }],
    extra: ['peer-1', 'other-claude-4'],
    seen: 'h-1-claude-2 (offline), h-1-claude-3 (online), h-1-claude-4 (online), other-claude-4 (online), peer-1 (online)',
  });
  equal(
    gapText(gaps as NonNullable<typeof gaps>),
    'missing: claude-1; offline: claude-2 (registration h-1-claude-2 is offline); extra: peer-1, other-claude-4; listed: h-1-claude-2 (offline), h-1-claude-3 (online), h-1-claude-4 (online), other-claude-4 (online), peer-1 (online)',
  );
});

test('no registration at all leaves every slot missing and lists none', () => {
  deepEqual(slotGaps([], 2), { missing: ['claude-1', 'claude-2'], offline: [], extra: [], seen: 'none' });
});
