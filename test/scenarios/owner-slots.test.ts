// The gap check behind restoring the Owner's Runner slots: nibfin-host has fewer or more slots
// than the run added, or does not serve them (Proposal R1.14 names them).
import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import type { HostStatus, NibfinHost } from '../../scenarios/lib/host-status.ts';
import { gapText, slotGaps } from '../../scenarios/lib/runners.ts';

const status = (change: Partial<NibfinHost> = {}): HostStatus => ({
  path: 'worker',
  source: 'host',
  host: 'present',
  workers: [],
  nibfinHost: {
    installed: true,
    service: 'active',
    name: 'desk-1',
    link: { state: 'connected', since: 'T' },
    slots: [{ provider: 'scripted', total: 2, busy: 0 }],
    jobs: [],
    ...change,
  },
});

test('exactly the count on a connected host, busy or not, is no gap', () => {
  equal(slotGaps(status({ slots: [{ provider: 'claude', total: 1, busy: 1 }, { provider: 'scripted', total: 1, busy: 0 }] }), 2), undefined);
});

test('missing, surplus and unserved slots are each named by their ordinals', () => {
  const short = slotGaps(status({ link: { state: 'key-refused' } }), 3) as NonNullable<ReturnType<typeof slotGaps>>;
  const down = 'not serving: its link to the Worker is key-refused';
  const seen = 'nibfin-host desk-1: service active, link key-refused, slots scripted 2 (0 busy), jobs none';
  deepEqual(short, {
    missing: ['claude-3'],
    offline: ['claude-1', 'claude-2'].map((slot) => ({ slot, name: 'desk-1', status: down })),
    foreign: [],
    extra: [],
    recorded: [],
    seen,
  });
  equal(
    gapText({ ...short, recorded: ['claude-1'] }),
    `missing: claude-3; offline: claude-1 (nibfin-host desk-1 is ${down}), claude-2 (nibfin-host desk-1 is ${down}); recorded changes: claude-1; read: ${seen}`,
  );
  deepEqual(slotGaps(status(), 1)?.extra, ['claude-2']);
});

test('a machine without nibfin-host leaves every slot missing', () => {
  const gaps = slotGaps({ path: 'worker', host: 'absent', workers: [] }, 2);
  deepEqual([gaps?.missing, gaps?.offline, gaps?.seen], [['claude-1', 'claude-2'], [], 'nibfin-host is not installed (path worker, host absent)']);
});
