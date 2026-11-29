// The gap check behind restoring the Owner's Runner slots claude-1 … claude-N: a slot is
// missing, offline, taken over by another account's label, or crowded out by registrations
// outside the slots (Proposal R1.14 names them, R4.18 routes the Owner's Jobs by its label).
import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { gapText, slotGaps } from '../../scenarios/lib/runners.ts';

const reg = (name: string, status = 'online', busy = false, labels?: string[]) => ({
  name,
  status,
  busy,
  ...(labels ? { labels: labels.map((l) => ({ name: l })) } : {}),
});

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
    foreign: [],
    extra: ['peer-1', 'other-claude-4'],
    recorded: [],
    seen: 'h-1-claude-2 (offline), h-1-claude-3 (online), h-1-claude-4 (online), other-claude-4 (online), peer-1 (online)',
  });
  equal(
    gapText(gaps as NonNullable<typeof gaps>),
    'missing: claude-1; offline: claude-2 (registration h-1-claude-2 is offline); extra: peer-1, other-claude-4; listed: h-1-claude-2 (offline), h-1-claude-3 (online), h-1-claude-4 (online), other-claude-4 (online), peer-1 (online)',
  );
});

test('no registration at all leaves every slot missing and lists none', () => {
  deepEqual(slotGaps([], 2), {
    missing: ['claude-1', 'claude-2'],
    offline: [],
    foreign: [],
    extra: [],
    recorded: [],
    seen: 'none',
  });
});

const owner = ['self-hosted', 'Linux', 'X64', 'nibfin', 'nibfin-127'];
const takenOver = ['self-hosted', 'Linux', 'X64', 'nibfin-333'];

test("an online slot whose registration carries another account's label and not the Owner's is a taken-over gap, named with its labels", () => {
  const regs = [reg('h-1-claude-1', 'online', false, takenOver), reg('h-1-claude-2', 'online', false, owner)];
  const gaps = slotGaps(regs, 2, 'nibfin-127');
  deepEqual(gaps, {
    missing: [],
    offline: [],
    foreign: [{ slot: 'claude-1', name: 'h-1-claude-1', labels: takenOver, want: 'nibfin-127' }],
    extra: [],
    recorded: [],
    seen: 'h-1-claude-1 (online), h-1-claude-2 (online)',
  });
  equal(
    gapText(gaps as NonNullable<typeof gaps>),
    'missing: none; offline: none; taken over: claude-1 (registration h-1-claude-1 has labels self-hosted,Linux,X64,nibfin-333, not nibfin-127); listed: h-1-claude-1 (online), h-1-claude-2 (online)',
  );
  // Without the Owner's label the check is the one before: only missing, offline and extra count.
  equal(slotGaps(regs, 2), undefined);
  // Every slot carrying the Owner's label is no gap; an offline slot stays offline, not taken over.
  equal(slotGaps([reg('h-1-claude-1', 'online', false, owner)], 1, 'nibfin-127'), undefined);
  deepEqual(slotGaps([reg('h-1-claude-1', 'offline', false, takenOver)], 1, 'nibfin-127')?.foreign, []);
});

test('recorded changes and a taken-over slot sit in the gap text between offline and listed', () => {
  equal(
    gapText({
      missing: [],
      offline: [],
      foreign: [{ slot: 'claude-2', name: 'h-1-claude-2', labels: [], want: 'nibfin-127' }],
      extra: ['peer-1'],
      recorded: ['claude-1', 'claude-2'],
      seen: 'h-1-claude-1 (online)',
    }),
    'missing: none; offline: none; taken over: claude-2 (registration h-1-claude-2 has labels none, not nibfin-127); extra: peer-1; recorded changes: claude-1, claude-2; listed: h-1-claude-1 (online)',
  );
});
