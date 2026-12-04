import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni, readHostState, readTask, userRuntimeDir } from '../../src/host/hoststate.ts';
import type { HostRun, LinuxHostState, WindowsHostState } from '../../src/host/hoststate.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext, Scenario } from '../../src/types.ts';
import { Check, message, outcomeOf, tail } from '../lib/check.ts';
import { parseHelp } from '../lib/gh.ts';
import { nibfinFacts, whoami } from '../lib/github.ts';
import { downProblem, errorLine, hostText, readHostStatus, sameUrl, slotTotal, workerAt } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';
import { readHostPorts } from '../lib/listeners.ts';
import { hostUnit, latestProviderRestart, runnerHostOf } from '../lib/runners.ts';
import type { RunnerHost } from '../lib/runners.ts';
import { startTask } from '../lib/start-task.ts';
import { DEADLINE, remoteWait } from '../lib/waits.ts';
import { detectCloudflareLogin, readWorkerGist } from '../lib/worker-gist.ts';
import type { WorkerRecord } from '../lib/worker-gist.ts';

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

/**
 * How the Worker that nibfin-host names lists this host, as status read it with the host's own
 * key: `online` is undefined when the host is not listed or the list could not be read. `text`
 * names the Worker, the host and every host listed, or why there is no list.
 */
export function workerListing(status: HostStatus): { online?: boolean; text: string } {
  const h = status.nibfinHost;
  const w = workerAt(status, h?.worker);
  if (!w)
    return {
      text: `status lists no Worker at ${h?.worker ?? 'an address nibfin-host does not name'} (Workers listed: ${status.workers.map((x) => x.url).join(', ') || 'none'})`,
    };
  if (w.statusError || !w.hosts)
    return { text: `the hosts of the Worker ${w.url} could not be read: ${w.statusError ? errorLine(w.statusError) : 'status reports none and no error'}` };
  const online = w.hosts.find((x) => x.name === h?.name)?.online;
  const how = online === undefined ? 'does not list' : online ? 'lists as online' : 'lists as offline';
  const hosts = w.hosts.map((x) => `${x.name} (${x.online ? 'online' : 'offline'})`).join(', ') || 'none';
  return { online, text: `the Worker ${w.url} ${how} the host ${h?.name ?? 'without a name'}; its hosts: ${hosts}` };
}

/**
 * Re-reads status every 10 s until nibfin-host is connected and its Worker lists it online, since
 * the harness restarted it before (its switch to the scripted provider). Returns the last status
 * and, when the bound passed first, what was still missing. A failed status command throws at once.
 */
export async function waitConnected(host: RunnerHost): Promise<{ status: HostStatus; problem?: string }> {
  const start = host.now();
  let last: HostStatus | undefined;
  let failed = false;
  try {
    const status = await remoteWait(host, 'nibfin-host to be connected', DEADLINE.runnerOnline, 10_000, async () => {
      failed = true;
      last = await readHostStatus(host.ghNibfin);
      failed = false;
      return downProblem(last) === undefined && workerListing(last).online ? last : undefined;
    });
    return { status };
  } catch (error) {
    if (host.signal.aborted || failed || !last) throw error;
    const r = latestProviderRestart(host.facts);
    const restart = r
      ? `the ${r.step} step last restarted nibfin-host (to ${r.restart.provider}) at ${r.restart.restartedAt} and it was connected at ${r.restart.settledAt}`
      : 'no harness restart of nibfin-host was recorded before this check';
    const down = downProblem(last);
    return {
      status: last,
      problem: `nibfin-host is not connected to its Worker after ${Math.round((host.now() - start) / 1000)} s${down === undefined ? '' : `: ${down}`}; ${hostText(last)}; ${workerListing(last).text}; ${restart}`,
    };
  }
}

/** The value of the last `slots:` line `runner add` printed, as text. */
export const slotsLine = (stdout: string): string | undefined =>
  [...stdout.matchAll(/^[ \t]*slots:[ \t]*(.*?)[ \t]*\r?$/gm)].at(-1)?.[1];

/** The slot totals by provider, as text that is the same for the same totals. */
const totalsOf = (status: HostStatus) =>
  (status.nibfinHost?.slots ?? []).map((s) => `${s.provider} ${s.total}`).sort().join(', ') || 'none';

/** `systemctl --user` of the host user, with the user manager's runtime directory the shell may not set. */
async function systemctlUser(ctx: RunContext, args: string[]): Promise<string> {
  const runtime = userRuntimeDir();
  const argv = ['systemctl', '--user', ...args];
  const r = await ctx.exec(argv, runtime === undefined ? {} : { env: { XDG_RUNTIME_DIR: runtime } });
  if (r.code !== 0) throw new Error(`${argv.join(' ')} exited ${r.code}: ${tail(r, 300) || 'no output'}`);
  return r.stdout;
}

/**
 * Proposal R5.15: the service runs now and starts at login. Podman's generator makes the unit from
 * a Quadlet file and applies its `[Install]` section itself, so its file state is `generated`, never
 * `enabled`, and what starts it is that `default.target` wants it.
 */
async function checkUnit(c: Check, ctx: RunContext, unit: string): Promise<void> {
  const show = await systemctlUser(ctx, ['show', '-p', 'ActiveState', '-p', 'UnitFileState', '-p', 'WantedBy', unit]);
  const prop = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(show)?.[1]?.trim() ?? '';
  for (const [name, want] of [['ActiveState', 'active'], ['UnitFileState', 'generated']] as const)
    c.that(prop(name) === want, 'R5.15', `${unit} has ${name}=${prop(name) || '(empty)'}, expected ${want}`);
  const wanted = (text: string) => text.split(/\s+/).includes('default.target');
  if (wanted(prop('WantedBy'))) return;
  // systemd may not report the reverse dependency; the unit's own text then says it.
  const installed = [...(await systemctlUser(ctx, ['cat', unit])).matchAll(/^WantedBy=(.*)$/gm)].map((m) => m[1] ?? '');
  c.that(
    installed.some(wanted),
    'R5.15',
    `${unit} does not start at login: systemctl --user show has WantedBy=${prop('WantedBy') || '(empty)'} and systemctl --user cat has WantedBy=${installed.join(' ') || '(none)'}, expected default.target`,
  );
}

/** Proposal R6.33: nibfin-host opens no inbound port. Returns the entry for a check that could not be reached. */
async function checkPorts(c: Check, host: RunnerHost, userId: number): Promise<string | undefined> {
  const ports = await readHostPorts(host, userId);
  c.that(!ports.published.length, 'R6.33', `the container ${ports.container} publishes ${ports.published.join(', ')}; nibfin-host must open no inbound port`);
  if (!ports.listening)
    return `whether nibfin-host listens on a port (R6.33): the container ${ports.container} has network mode ${ports.networkMode}, so its listening sockets cannot be told from the host's`;
  c.that(
    !ports.listening.length,
    'R6.33',
    `the container ${ports.container} (network mode ${ports.networkMode}) listens on ${ports.listening.join(', ')}; nibfin-host must only connect out`,
  );
  return undefined;
}

/**
 * Judges that the output of a `runner add` or `runner remove` shows no Cloudflare login (Proposal
 * R5.89). Not for `--help`, whose text says that no Cloudflare sign-in is needed.
 */
export function checkNoCloudflareLogin(c: Check, command: string, result: ExecResult): void {
  const login = detectCloudflareLogin(`${result.stdout}\n${result.stderr}`);
  if (login)
    c.fail('R5.89', `${command} shows a Cloudflare login in the line "${login.line}"; it must find the Worker without one: ${tail(result)}`);
}

/**
 * Judges that nibfin-host's Worker is the one the owner's gist names (Proposal R5.89). `worker` is
 * the URL that was read and `source` where; `gist` is the record the harness read from GitHub itself,
 * or that read's error. It cannot tell which of the two places the command took the URL from.
 */
export function checkWorkerOfGist(
  c: Check,
  o: { command: string; worker: string | undefined; source?: string; gist: { record: WorkerRecord } | { error: string } },
): void {
  const { command, worker, source = 'host.nibfinHost.worker of gh nibfin status --json', gist } = o;
  if ('error' in gist) {
    c.fail('R5.89', `the Worker of ${command} cannot be compared with the owner's gist: ${gist.error}`);
    return;
  }
  const { workerUrl, problems } = gist.record;
  if (!workerUrl) c.fail('R5.89', `the Worker of ${command} cannot be compared: the owner's gist names no Worker: ${problems.join(', ')}`);
  else if (!worker) c.fail('R5.89', `${command}: ${source} names no Worker, but workerUrl in the owner's gist is ${workerUrl}`);
  else
    c.that(
      sameUrl(worker, workerUrl),
      'R5.89',
      `${command}: ${source} is ${worker}, but workerUrl in the owner's gist is ${workerUrl}`,
    );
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
  rules: ['R5.25', 'R5.26', 'R5.27', 'R5.28', 'R5.29', 'R5.13', 'R5.15', 'R5.89', 'R6.33'],
  platforms: ['linux', 'windows'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const facts = nibfinFacts(ctx);
    const notReached: string[] = [];
    // How many slots the nibfin step asked for; the --help check below still reads the default of 2 (R5.26).
    const n = facts.runnerCount;
    const { peer } = ctx.sandbox;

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
    const unit = hostUnit(me.id);
    const host = runnerHostOf(ctx);
    const { status, problem } = await waitConnected(host);
    const h = status.nibfinHost;
    if (problem !== undefined) c.fail('R5.29', problem);

    const add = facts.commands[0];
    const slots = slotsLine(add?.stdout ?? '');
    c.that(
      slots === String(n),
      'R5.26',
      `runner add claude --count ${n} printed ${slots === undefined ? `no slots: line (${tail(add ?? { stdout: '', stderr: '' }, 300) || 'no output'})` : `slots: ${slots}`}, expected slots: ${n}`,
    );
    c.that(slotTotal(status) === n, 'R5.26', `status reports ${slotTotal(status)} slot(s) after runner add claude --count ${n}, expected ${n}; ${hostText(status)}`);

    c.that(h?.installed === true && h.service === 'active', 'R5.29', `nibfin-host must be installed with an active service after runner add; ${hostText(status)}`);
    if (facts.hostBefore.platform === 'linux') {
      const had = facts.hostBefore.units.find((u) => u.name === unit);
      c.that(!had, 'R5.29', `the host already had ${unit} (${had?.state}) before runner add, so runner add did not install it`);
    }
    c.that(
      add?.code === 0 && facts.runnerAddDir !== undefined,
      'R5.29',
      `runner add exited ${add?.code ?? 'without a recorded code'} in ${facts.runnerAddDir ?? 'a directory that was not recorded'}; it must register the host from a directory outside any Repository`,
    );
    const gist = await readWorkerGist(ctx.github).then(
      ({ record }) => ({ record }),
      (error: unknown) => ({ error: message(error) }),
    );
    if ('error' in gist) c.fail('R5.29', gist.error);
    else {
      const { record } = gist;
      c.that(
        record.workerUrl !== undefined && sameUrl(record.workerUrl, h?.worker),
        'R5.29',
        `nibfin-host uses the Worker ${h?.worker ?? '(none named)'}, but the account's record gist names ${record.workerUrl ?? 'none'}${record.problems.length ? ` (${record.problems.join('; ')})` : ''}`,
      );
    }
    // The nibfin step ran this command with every Cloudflare variable empty and recorded its output.
    const addCmd = `runner add claude --count ${n} --yes`;
    if (add?.args.join(' ') !== addCmd)
      c.fail('R5.89', `the nibfin step recorded no output of ${addCmd}, so whether it needed a Cloudflare login is unknown; its first command: ${add?.args.join(' ') ?? 'none'}`);
    else {
      c.that(add.code === 0, 'R5.89', `${addCmd}, run with no Cloudflare credential, exited ${add.code}: ${tail(add)}`);
      checkNoCloudflareLogin(c, addCmd, add);
    }
    checkWorkerOfGist(c, { command: addCmd, worker: h?.worker, gist });

    await c.part('R6.33', async () => {
      const entry = await checkPorts(c, host, me.id);
      if (entry !== undefined) notReached.push(entry);
    });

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
      await c.part('R5.15', () => checkUnit(c, ctx, unit));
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
        const slotsBefore = totalsOf(await readHostStatus(host.ghNibfin));
        const r = await ctx.ghNibfin(['runner', 'add', 'claude', '--count', '1', '--yes'], { env: { PATH: bin } });
        c.that(r.code !== 0, 'R5.27', `runner add without Podman on PATH exited 0 (${tail(r, 300)})`);
        c.that(
          /podman/i.test(r.stdout + r.stderr),
          'R5.27',
          `runner add without Podman does not name Podman: ${tail(r, 300)}`,
        );
        const after = await readHostStatus(host.ghNibfin);
        c.that(
          totalsOf(after) === slotsBefore,
          'R5.27',
          `runner add without Podman changed the slots from ${slotsBefore} to ${totalsOf(after)}; ${hostText(after)}`,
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
    return outcomeOf(
      c,
      notReached,
      `runner add in ${facts.runnerAddDir} installed nibfin-host ${h?.name}, which is connected to the account's Worker ${h?.worker} with ${n} slots and no published or listening port; it needed no Cloudflare login and the Worker is the one the owner's gist names; always-on setup applied on ${ctx.target.platform}`,
    );
  },
};
