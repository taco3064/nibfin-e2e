// dashboard-updates' Runner precondition before fixture E (Proposal R9.23, R9.24 need the Owner's
// local Runners online): its failure names what was read, and after an earlier recorded Runner
// change it is run state naming that change and the next step (Proposal R1.14, R8.19).
import { equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { localRunnerPrecondition } from '../../scenarios/dashboard/updates.ts';
import { recordRunnerEvent } from '../../scenarios/lib/runners.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { Platform, RunContext } from '../../src/types.ts';
import { fakeHostContext } from '../host/fakes.ts';

/**
 * A context whose execution sandbox lists `regs` and whose host reports every
 * `nibfin-runner-<slot>.service` of the 4 provisioned slots as `states[slot]` (inactive by default).
 */
function host(
  regs: { id: number; name: string; status: string; labels: string[] }[],
  platform: Platform = 'linux',
  states: Record<string, string> = {},
) {
  const calls: string[] = [];
  const ctx: RunContext = {
    ...fakeHostContext,
    github: {
      ...fakeHostContext.github,
      list: async <T>() => regs.map((r) => ({ ...r, busy: false, labels: r.labels.map((name) => ({ name })) })) as T[],
    },
    exec: async (argv): Promise<ExecResult> => {
      calls.push(argv.join(' '));
      const slot = /nibfin-runner-(claude-\d+)\.service/.exec(argv.join(' '))?.[1] ?? '';
      return { code: 3, stdout: `${states[slot] ?? 'inactive'}\n`, stderr: '' };
    },
    browserEnv: () => ({ XDG_RUNTIME_DIR: '/run/user/1001' }),
    target: { ghNibfinCommit: 'a'.repeat(40), platform, realAi: false },
    log: () => {},
    facts: (id) =>
      id === 'nibfin'
        ? { commands: [], imageDigest: 'sha256:d', executionPr: 1, peerPr: 2, hostBefore: {}, runnerCount: 4 }
        : undefined,
    defer: () => {},
    upcoming: () => [],
  };
  return { ctx, calls };
}

const owner = ['self-hosted', 'Linux', 'X64', 'nibfin', 'nibfin-127'];
const offline = (n: number) => ({ id: 115 + n, name: `h-1-claude-${n}`, status: 'offline', labels: owner });

test('two online Runners pass the precondition without reading the local units', async () => {
  const h = host([
    { ...offline(1), status: 'online' },
    { ...offline(2), status: 'online' },
  ]);
  await localRunnerPrecondition(h.ctx);
  equal(h.calls.length, 0);
});

test('with no Runner event recorded, the precondition keeps its text and names each registration and local unit', async () => {
  const h = host([offline(1), offline(2), offline(3), offline(4)], 'linux', { 'claude-2': 'active' });
  await rejects(localRunnerPrecondition(h.ctx), (error: Error) => {
    equal(
      error.message,
      'precondition: two online claude Runners are needed before dispatch, found h-1-claude-1 (id 116, offline, labels self-hosted,Linux,X64,nibfin,nibfin-127), h-1-claude-2 (id 117, offline, labels self-hosted,Linux,X64,nibfin,nibfin-127), h-1-claude-3 (id 118, offline, labels self-hosted,Linux,X64,nibfin,nibfin-127), h-1-claude-4 (id 119, offline, labels self-hosted,Linux,X64,nibfin,nibfin-127); local units: nibfin-runner-claude-1.service is inactive, nibfin-runner-claude-2.service is active, nibfin-runner-claude-3.service is inactive, nibfin-runner-claude-4.service is inactive; nothing was created and nothing is asserted about the product',
    );
    return true;
  });
  equal(h.calls[0], 'systemctl --user is-active nibfin-runner-claude-1.service');

  // On Windows the services run inside the podman machine VM, so their states are not read.
  const w = host([], 'windows');
  await rejects(
    localRunnerPrecondition(w.ctx),
    /^Error: precondition: two online claude Runners are needed before dispatch, found none; nothing was created and nothing is asserted about the product$/,
  );
  equal(w.calls.length, 0);
});

test('after an earlier recorded Runner change, the precondition fails as run state naming it, any restore after it and the next step', async () => {
  const lost = host([offline(1), offline(2)]);
  recordRunnerEvent(lost.ctx.github, {
    kind: 'lost',
    text: 'claude-1 after the public runner add in collaborator-register: taken over (carries the collaborator\'s label nibfin-333)',
  });
  await rejects(localRunnerPrecondition(lost.ctx), (error: Error) => {
    match(
      error.message,
      /^run state: an earlier scenario changed the Owner's Runners and no successful restore was recorded after it, so this scenario's checks were not reached: claude-1 after the public runner add in collaborator-register: taken over \(carries the collaborator's label nibfin-333\); next step: fix the cause named there .*; this scenario's precondition: precondition: two online claude Runners are needed before dispatch, found h-1-claude-1 \(id 116, offline, /,
    );
    return true;
  });

  const restored = host([offline(1), offline(2)]);
  recordRunnerEvent(restored.ctx.github, { kind: 'lost', text: 'claude-1 taken over' });
  recordRunnerEvent(restored.ctx.github, { kind: 'restored', text: "the Owner's slots were restored after collaborator-remove" });
  await rejects(
    localRunnerPrecondition(restored.ctx),
    /^Error: run state: an earlier scenario changed the Owner's Runners \(claude-1 taken over\); a restore was recorded after it \(the Owner's slots were restored after collaborator-remove\), yet this scenario's Runner precondition still fails, so its checks were not reached; next step: check the Runner set the restore left/,
  );
});
