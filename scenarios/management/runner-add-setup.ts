import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni, readHostState, readTask, userRuntimeDir } from '../../src/host/hoststate.ts';
import type { HostRun, LinuxHostState, WindowsHostState } from '../../src/host/hoststate.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, tail } from '../lib/check.ts';
import { parseHelp } from '../lib/gh.ts';
import { nibfinFacts, registrations, whoami } from '../lib/github.ts';
import type { Registration } from '../lib/github.ts';
import {
  historyText,
  isoOf,
  latestProviderRestart,
  runnerHostOf,
  runnerSlot,
  slotUnits,
  unitText,
} from '../lib/runners.ts';
import type { ProviderRestart, RunnerHost, StatusRead, UnitRead } from '../lib/runners.ts';
import { startTask } from '../lib/start-task.ts';
import { readMachine } from '../lib/vm.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';

export const hostRun =
  (ctx: RunContext): HostRun =>
    (argv, env) =>
      ctx.exec(argv, { env });

/** User units enabled now that were not enabled before runner add. */
export function newEnabledUnits(before: LinuxHostState, now: LinuxHostState): string[] {
  const had = new Set(before.units.filter((u) => u.state === 'enabled').map((u) => u.name));
  return now.units.filter((u) => u.state === 'enabled' && !had.has(u.name)).map((u) => u.name);
}

export const newTasks = (before: WindowsHostState, now: WindowsHostState) =>
  now.tasks.filter((t) => !before.tasks.includes(t));

/** `.wslconfig` changes: keys whose value changed or vanished, and keys that appeared. */
export function wslconfigChanges(
  before: string | null,
  now: string | null,
): { changed: string[]; added: string[]; now: Record<string, Record<string, string>> } {
  const a = parseIni(before);
  const b = parseIni(now);
  const changed: string[] = [];
  const added: string[] = [];
  for (const [s, keys] of Object.entries(a))
    for (const [k, v] of Object.entries(keys)) if (b[s]?.[k] !== v) changed.push(`[${s}] ${k}`);
  for (const [s, keys] of Object.entries(b))
    for (const k of Object.keys(keys)) if (a[s]?.[k] === undefined) added.push(`[${s}] ${k}`);
  return { changed, added, now: b };
}

/** Each registration's status reads during the R5.26 online check, and when the check started (host clock, ms). */
export interface OnlineWait {
  startedAt: number;
  endedAt: number;
  histories: Map<string, StatusRead[]>;
}

const statusIn = (rs: { name: string; status: string }[], name: string) =>
  rs.find((r) => r.name === name)?.status ?? 'missing';

/**
 * Proposal R5.26's online check on settled state: starting from the registrations the
 * scenario already read (`first`), re-reads the execution sandbox's registrations every 10 s
 * until each of `names` reads online in the same read, or `boundMs` passes. A failed read
 * throws; the bound ending does not, since the histories say which registration stayed offline.
 */
export async function waitRegistrationsOnline(
  host: Pick<RunnerHost, 'github' | 'now' | 'sleep' | 'signal'>,
  execution: string,
  names: string[],
  first: { name: string; status: string }[],
  boundMs: number,
): Promise<OnlineWait> {
  const startedAt = host.now();
  const histories = new Map<string, StatusRead[]>(names.map((n) => [n, [{ at: startedAt, status: statusIn(first, n) }]]));
  const allOnline = () => names.every((n) => histories.get(n)?.at(-1)?.status === 'online');
  let seeded = true;
  let readError: unknown;
  try {
    await remoteWait(host, `runner registrations of ${execution} to read online`, boundMs, 10_000, async () => {
      if (!seeded) {
        let rs: Registration[];
        try {
          rs = await registrations(host.github, execution);
        } catch (error) {
          readError = error;
          throw error;
        }
        const at = host.now();
        for (const n of names) histories.get(n)?.push({ at, status: statusIn(rs, n) });
      }
      seeded = false;
      return allOnline() ? true : undefined;
    });
  } catch (error) {
    if (host.signal.aborted || error === readError) throw error;
  }
  return { startedAt, endedAt: host.now(), histories };
}

/** What the R5.26 failure names besides the registration: the VM or host, the units and the harness's latest restart. */
export interface OnlineEvidence {
  /** `podman machine <name> is <State>` on Windows, the Linux host otherwise, or the failed read. */
  vm: string;
  units: Map<string, UnitRead>;
  restart?: { step: string; restart: ProviderRestart };
}

/** Reads the OnlineEvidence for the slots of registrations still offline after the wait. */
export async function onlineEvidence(host: RunnerHost, slots: string[]): Promise<OnlineEvidence> {
  let vm = 'Runners run on this Linux host (no VM)';
  if (host.platform === 'windows') {
    try {
      const m = await readMachine(host.exec);
      vm = `podman machine ${m.name} is ${m.state || 'in an unreported state'}`;
    } catch (error) {
      vm = `podman machine state unreadable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  let units: Map<string, UnitRead>;
  try {
    units = await slotUnits(host, slots);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    units = new Map(slots.map((slot) => [slot, { error: reason }]));
  }
  const restart = latestProviderRestart(host.facts);
  return restart ? { vm, units, restart } : { vm, units };
}

/**
 * The R5.26 online result of a wait: one problem per registration still offline at the end,
 * naming its status history, when it last read online, the VM or host, its unit and the
 * harness's latest provider restart (so an offline period that follows the harness's own
 * restart reads as such), and a note naming the offline reads of those that came online.
 * `evidence` is read only when a problem is found. No Runner journal or log text is named.
 */
export async function onlineResult(
  wait: OnlineWait,
  evidence: (slots: string[]) => Promise<OnlineEvidence>,
): Promise<{ problems: string[]; note?: string }> {
  const entries = [...wait.histories];
  const offline = entries.filter(([, h]) => h.at(-1)?.status !== 'online');
  const recovered = entries
    .map(([name, h]) => [name, h.filter((r) => r.status !== 'online')] as const)
    .filter(([name, bad]) => bad.length && !offline.some(([n]) => n === name));
  const note = recovered.length
    ? `offline reads before online: ${recovered.map(([name, bad]) => `${name} ${historyText(bad)}`).join('; ')}`
    : undefined;
  if (!offline.length) return note === undefined ? { problems: [] } : { problems: [], note };
  const ev = await evidence(offline.map(([name]) => runnerSlot(name)).filter((s): s is string => s !== undefined));
  const waited = Math.round((wait.endedAt - wait.startedAt) / 1000);
  const problems = offline.map(([name, h]) => {
    const lastOnline = h.filter((r) => r.status === 'online').at(-1);
    const firstOff = h.find((r) => r.status !== 'online');
    const slot = runnerSlot(name);
    const unit = slot
      ? `unit nibfin-runner-${slot}.service ${unitText(ev.units.get(slot))}`
      : 'no Runner slot in the registration name';
    let restart = 'no harness provider restart was recorded before this check';
    if (ev.restart) {
      const r = ev.restart.restart;
      const gap = firstOff ? Math.round((firstOff.at - Date.parse(r.settledAt)) / 1000) : undefined;
      const when = gap === undefined ? '' : gap >= 0 ? `, ${gap} s before the first offline read` : `, ${-gap} s after the first offline read`;
      restart = `the ${ev.restart.step} step last restarted ${r.slots.join(', ')} (to ${r.provider}) at ${r.restartedAt} and they settled at ${r.settledAt}${when}`;
    }
    return [
      `registration ${name} is ${h.at(-1)?.status ?? 'unread'} after ${waited} s, expected online`,
      `status history ${historyText(h)}`,
      `last read online ${lastOnline ? isoOf(lastOnline.at) : `not since the check started at ${isoOf(wait.startedAt)}`}`,
      ev.vm,
      unit,
      restart,
    ].join('; ');
  });
  return note === undefined ? { problems } : { problems, note };
}

/** Finds a program on the host PATH (argv-only `which`). */
async function which(ctx: RunContext, program: string): Promise<string> {
  const r = await ctx.exec(['which', program]);
  const p = r.stdout.trim().split('\n')[0];
  if (r.code !== 0 || !p) throw new Error(`${program} is not on the host PATH`);
  return p;
}

export const runnerAddSetup: Scenario = {
  id: 'runner-add-setup',
  rules: ['R5.25', 'R5.26', 'R5.27', 'R5.28', 'R5.29', 'R5.13', 'R5.15'],
  platforms: ['linux', 'windows'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const facts = nibfinFacts(ctx);
    // How many Runners the nibfin step asked for; the --help check below still reads the default of 2 (R5.26).
    const n = facts.runnerCount;
    const { execution, peer } = ctx.sandbox;

    const order = facts.commands.map((x) => x.args.slice(0, 2).join(' '));
    c.that(
      order[0] === 'runner add' &&
        order[1] === 'init --yes' &&
        order[2] === `init -R` &&
        facts.commands.slice(0, 3).every((x) => x.code === 0),
      'R5.25',
      `expected runner add, then init, then init -R ${peer}, each exiting 0; saw ${facts.commands.map((x) => `${x.args.join(' ')} → ${x.code}`).join(', ')}`,
    );

    const me = await whoami(ctx.github);
    const label = `nibfin-${me.id}`;
    const regs = await registrations(ctx.github, execution);
    c.that(
      regs.length === n,
      'R5.26',
      `${execution} lists ${regs.length} runner registrations after runner add claude --count ${n}, expected ${n}`,
    );
    // Online is judged on settled state: a registration may read offline for a while after a
    // restart, so the check re-reads within the bound a restarted Runner has to show online.
    const host = runnerHostOf(ctx);
    const wait = await waitRegistrationsOnline(
      host,
      execution,
      regs.map((r) => r.name),
      regs,
      DEADLINE.runnerOnline,
    );
    const online = await onlineResult(wait, (slots) => onlineEvidence(host, slots));
    for (const p of online.problems) c.that(false, 'R5.26', p);
    for (const r of regs) {
      c.that(
        r.labels.some((l) => l.name === label),
        'R5.29',
        `registration ${r.name} lacks the label ${label} (labels: ${r.labels.map((l) => l.name).join(', ')})`,
      );
    }
    const peerRegs = await registrations(ctx.github, peer);
    c.that(
      peerRegs.length === 0,
      'R5.29',
      `${peer} lists ${peerRegs.length} runner registrations; Runners must register only to the directory's repository ${execution}`,
    );

    await c.part('R5.26', async () => {
      const help = await ctx.ghNibfin(['runner', 'add', '--help']);
      const count = parseHelp(help.stdout).flags.find((f) => f.name === 'count');
      c.that(
        help.code === 0 && count?.default === '2',
        'R5.26',
        `runner add --help shows --count with default ${count?.default ?? 'none'}, expected 2 (${tail(help, 200)})`,
      );
    });

    const run = hostRun(ctx);
    const now = await readHostState(run, ctx.target.platform);
    if (now.platform === 'linux' && facts.hostBefore.platform === 'linux') {
      const before = facts.hostBefore;
      const units = newEnabledUnits(before, now);
      c.that(
        units.length >= n,
        'R5.15',
        `expected at least ${n} new enabled systemd user units after runner add, found ${units.length} (${units.join(', ') || 'none'})`,
      );
      for (const u of units) {
        const runtime = userRuntimeDir();
        const a = await ctx.exec(
          ['systemctl', '--user', 'is-active', u],
          runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } },
        );
        c.that(
          a.stdout.trim() === 'active',
          'R5.15',
          `user unit ${u} is ${a.stdout.trim() || `not active (${tail(a, 100)})`}`,
        );
      }
      c.that(now.linger === 'yes', 'R5.15', `Linger is "${now.linger}" for the host user, expected yes`);
      const sysAdded = now.systemFiles.filter((f) => !before.systemFiles.includes(f));
      const sysGone = before.systemFiles.filter((f) => !now.systemFiles.includes(f));
      c.that(
        !sysAdded.length && !sysGone.length,
        'R5.28',
        `/etc/systemd/system changed: added ${sysAdded.join(', ') || 'nothing'}, removed ${sysGone.join(', ') || 'nothing'}`,
      );

      await c.part('R5.27', async () => {
        // A PATH with gh (and git, which gh may need to find the repository) but no Podman.
        const bin = ctx.workPath('no-podman-bin');
        rmSync(bin, { recursive: true, force: true });
        mkdirSync(bin, { recursive: true });
        for (const p of ['gh', 'git']) symlinkSync(await which(ctx, p), join(bin, p));
        const r = await ctx.ghNibfin(['runner', 'add', 'claude', '--count', '1', '--yes'], { env: { PATH: bin } });
        c.that(r.code !== 0, 'R5.27', `runner add without Podman on PATH exited 0 (${tail(r, 300)})`);
        c.that(
          /podman/i.test(r.stdout + r.stderr),
          'R5.27',
          `runner add without Podman does not name Podman: ${tail(r, 300)}`,
        );
        const after = await registrations(ctx.github, execution);
        c.that(
          after.length === n,
          'R5.27',
          `runner add without Podman changed the registrations to ${after.length}, expected ${n}`,
        );
      });
    }
    if (now.platform === 'windows' && facts.hostBefore.platform === 'windows') {
      const before = facts.hostBefore;
      await c.part('R5.27', async () => {
        const r = await ctx.exec(['podman', 'machine', 'inspect']);
        const state = r.code === 0 ? (JSON.parse(r.stdout) as { State?: string }[])[0]?.State : undefined;
        c.that(
          state === 'running',
          'R5.27',
          `podman machine is ${state ?? `not readable (${tail(r, 200)})`} after runner add, expected running`,
        );
      });
      const w = wslconfigChanges(before.wslconfig, now.wslconfig);
      c.that(
        w.now.wsl2?.vmidletimeout === '-1',
        'R5.13',
        `.wslconfig [wsl2] vmIdleTimeout is ${w.now.wsl2?.vmidletimeout ?? 'absent'}, expected -1`,
      );
      const changedOther = w.changed.filter((k) => k !== '[wsl2] vmidletimeout');
      c.that(
        !changedOther.length,
        'R5.13',
        `.wslconfig settings that existed before runner add changed: ${changedOther.join(', ')}`,
      );
      const addedOther = w.added.filter((k) => k !== '[wsl2] vmidletimeout');
      c.that(!addedOther.length, 'R5.28', `runner add wrote other .wslconfig settings: ${addedOther.join(', ')}`);

      const tasks = newTasks(before, now);
      const details = await Promise.all(tasks.map(async (t) => ({ t, d: await readTask(run, t) })));
      const starter = startTask(details);
      if (
        c.that(
          !!starter,
          'R5.13',
          `no new scheduled task runs podman machine start (new tasks: ${tasks.join(', ') || 'none'})`,
        ) &&
        starter
      ) {
        const logon = starter.d.triggers.includes('MSFT_TaskLogonTrigger');
        const other = starter.d.triggers.some((t) => t !== 'MSFT_TaskLogonTrigger');
        c.that(
          logon && other,
          'R5.13',
          `task ${starter.t} triggers are ${starter.d.triggers.join(', ') || 'none'}; expected a logon trigger and one for resume from sleep`,
        );
      }
    }
    return c.outcome(
      `${n} Runners online on ${execution} with ${label}; always-on setup applied on ${ctx.target.platform}${online.note ? `; ${online.note}` : ''}`,
    );
  },
};
