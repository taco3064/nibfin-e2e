import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Env } from '../../src/host/exec.ts';
import { runnerCount, whoami } from './github.ts';
import { commandOutput, hostText, providerProblem, readHostStatus } from './host-status.ts';
import { gapText, hostUnit, restartHost, slotGaps, slotsOf, waitForIdleRunners } from './runners.ts';
import type { ProviderRestart, RunnerHost, SlotGaps } from './runners.ts';
import { readMachine, shQuote, vmExec } from './vm.ts';

/** Nibfin's data folder on the host (gh-nibfin docs: `${XDG_DATA_HOME:-~/.local/share}/nibfin`). */
const dataDir = (env: Env) =>
  join(env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'share'), 'nibfin');

/**
 * The directory of one GitHub Actions runner slot, as gh-nibfin lays it out for an account that
 * has not run `setup`. nibfin-host has no such directory. This and the `.env` helpers below only
 * serve model-choice and the collaborator scenarios, whose own rewrites (#1124, #1132) remove them.
 */
export function runnerDir(env: Env, slot: string): string {
  return join(dataDir(env), 'runners', slot);
}

/** Sets (or, with undefined, removes) `KEY=value` in a `.env` text, keeping every other line. Idempotent. */
export function withEnvLine(text: string, key: string, value: string | undefined): string {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kept = lines.filter((l) => !l.startsWith(`${key}=`));
  if (value !== undefined) kept.push(`${key}=${value}`);
  return kept.length ? kept.join('\n') + '\n' : '';
}

export function editRunnerEnv(env: Env, slot: string, key: string, value: string | undefined): void {
  const file = join(runnerDir(env, slot), '.env');
  writeFileSync(file, withEnvLine(readFileSync(file, 'utf8'), key, value));
}

/** The value of the last `NIBFIN_PROVIDER=` line of a `.env` text, or undefined when it has none. */
export function providerOf(text: string): string | undefined {
  let value: string | undefined;
  for (const line of text.replace(/\r/g, '').split('\n'))
    if (line.startsWith('NIBFIN_PROVIDER=')) value = line.slice('NIBFIN_PROVIDER='.length).trim();
  return value;
}

/** The providers the harness writes: the test-only `scripted` one (Proposal R8.26) and Claude for real-AI runs. */
export type SandboxProvider = 'scripted' | 'claude';

/** nibfin-host's `settings.json`; the harness changes only `providers.<p>.slots`. */
export type HostSettings = Record<string, unknown>;

/** The settings with `count` slots for `provider` and 0 for every other one, everything else and the order kept. */
export function withProviderSlots(settings: HostSettings, provider: SandboxProvider, count: number): HostSettings {
  const providers: Record<string, HostSettings> = {};
  for (const [name, p] of Object.entries(providersOf(settings))) providers[name] = { ...p, slots: name === provider ? count : 0 };
  providers[provider] ??= { slots: count };
  return { ...settings, providers };
}

function providersOf(settings: HostSettings): Record<string, HostSettings> {
  const isObject = (v: unknown): v is HostSettings => typeof v === 'object' && v !== null && !Array.isArray(v);
  const p = settings.providers;
  if (!isObject(p) || !Object.values(p).every(isObject))
    throw new Error("nibfin-host's settings.json has no providers object");
  return p as Record<string, HostSettings>;
}

const MARK = 'nibfin-e2e-settings';

/** The directory of the user's nibfin-host on the host (gh-nibfin docs, "nibfin-host"). */
export const hostDir = (env: Env, userId: number) => join(dataDir(env), 'host', String(userId));

/** The same settings file inside the podman machine VM, as a shell word (Proposal R5.10). */
const vmSettings = (userId: number) => `"\${XDG_DATA_HOME:-$HOME/.local/share}/nibfin/host/${userId}/settings.json"`;

/**
 * The settings of the user's nibfin-host, or undefined when the file does not exist. Inside the
 * VM the text is printed as base64 on a marked line, so nothing a login shell prints is read as
 * part of it. Only this file is read, never the `host-key` beside it.
 */
async function readSettings(host: RunnerHost, userId: number): Promise<HostSettings | undefined> {
  hostUnit(userId); // Refuses an id that cannot form a path.
  let where: string;
  let text: string;
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    where = `settings.json of nibfin-host-${userId} inside podman machine ${machine.name}`;
    const out = await vmExec(
      host.exec,
      machine.name,
      `f=${vmSettings(userId)}; if [ -e "$f" ]; then b=$(base64 -w0 "$f") || exit 3; printf '%s %s\\n' ${MARK} "$b"; else printf '%s -\\n' ${MARK}; fi`,
    );
    const line = out.replace(/\r/g, '').split('\n').find((l) => l.startsWith(`${MARK} `));
    if (line === undefined) throw new Error(`${where}: the read printed no ${MARK} line`);
    const value = line.slice(MARK.length + 1).trim();
    if (value === '-') return undefined;
    text = Buffer.from(value, 'base64').toString('utf8');
  } else {
    where = join(hostDir(host.env, userId), 'settings.json');
    try {
      const read = host.files ? await host.files.read(where) : readFileSync(where, 'utf8');
      if (read === undefined) return undefined;
      text = read;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(`${where} cannot be read: ${(error as Error).message}`, { cause: error });
    }
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${where} is not valid JSON`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${where} is not a JSON object`);
  return v as HostSettings;
}

/** Replaces the settings file through a temporary file (mode 0600) and a rename, so it is whole at any moment, and reads it back. */
async function writeSettings(host: RunnerHost, userId: number, settings: HostSettings): Promise<void> {
  const text = JSON.stringify(settings, null, 2) + '\n';
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    await vmExec(
      host.exec,
      machine.name,
      `umask 077; f=${vmSettings(userId)}; t="$f.e2e"; rm -f "$t"; printf %s ${shQuote(Buffer.from(text).toString('base64'))} | base64 -d > "$t" && mv -f "$t" "$f" || { rm -f "$t"; exit 4; }`,
    );
  } else if (host.files) {
    const file = join(hostDir(host.env, userId), 'settings.json');
    try {
      await host.files.replace(file, text);
    } catch (error) {
      throw new Error(`${file} cannot be written: ${(error as Error).message}`, { cause: error });
    }
  } else {
    const file = join(hostDir(host.env, userId), 'settings.json');
    const temporary = `${file}.e2e`;
    try {
      // A leftover of an interrupted write could have another mode.
      rmSync(temporary, { force: true });
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw new Error(`${file} cannot be written: ${(error as Error).message}`, { cause: error });
    }
  }
  if (!isDeepStrictEqual(await readSettings(host, userId), settings))
    throw new Error(`settings.json of nibfin-host-${userId} reads back different from what was written`);
}

/**
 * Puts every slot of this host's nibfin-host on `provider` (gh-nibfin offers no `scripted` option,
 * Proposal R8.26; this file is the Runner's provider setting, R4.17) and restarts nibfin-host so
 * its next job uses it. It first waits until all `count` slots (what the `nibfin` step added by
 * default) are idle, and checks the slots after the restart. It restarts also when the file
 * already has the wanted slots, because an earlier write may not have been loaded. Returns when
 * the restart was issued and when nibfin-host was connected again.
 */
export async function setRunnerProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  count: number = runnerCount(host.facts),
): Promise<ProviderRestart> {
  await waitForIdleRunners(host, count);
  const { id } = await whoami(host.github);
  const settings = await readSettings(host, id);
  if (!settings) throw new Error(`run state: nibfin-host-${id} has no settings.json, so its provider cannot be set`);
  await writeSettings(host, id, withProviderSlots(settings, provider, count));
  const restart = await restartHost(host);
  await requireProvider(host, provider, count);
  host.log(
    `the ${count} Runner slots run on ${provider} (nibfin-host restarted at ${restart.restartedAt}, connected at ${restart.settledAt})`,
  );
  return { provider, slots: slotsOf(count), ...restart };
}

/**
 * Throws as run state unless all `count` slots of this host's nibfin-host are on `provider`, so no
 * fixture job runs on another provider by accident (Proposal R8.27).
 */
export async function requireProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  count: number = runnerCount(host.facts),
): Promise<void> {
  const status = await readHostStatus(host.ghNibfin);
  const problem = providerProblem(status, provider, count);
  if (problem !== undefined)
    throw new Error(`run state: ${problem}; expected ${provider} (Proposal R8.27); ${hostText(status)}`);
}

/**
 * Moves every slot in the settings file to `claude` without a restart, so a following `runner
 * remove claude` finds them: it answers `no_runners` for slots on `scripted` and would leave
 * nibfin-host and its key behind. The running nibfin-host keeps its slots until `runner remove`
 * restarts it with 0, so no job runs on Claude in between. A missing file, or no slot, is skipped.
 */
export async function slotsToClaude(host: RunnerHost): Promise<void> {
  const { id } = await whoami(host.github);
  const settings = await readSettings(host, id);
  if (!settings) return;
  const total = Object.values(providersOf(settings)).reduce((n, p) => n + (typeof p.slots === 'number' ? p.slots : 0), 0);
  if (total > 0) await writeSettings(host, id, withProviderSlots(settings, 'claude', total));
}

/** Removes every `claude` slot with the Owner's own command; `no_runners` means there was none left. */
export async function removeClaudeSlots(host: RunnerHost): Promise<void> {
  const r = await host.ghNibfin(['runner', 'remove', 'claude', '--yes']);
  if (r.code !== 0 && !/\bno_runners\b/.test(r.stdout + r.stderr))
    throw new Error(`gh nibfin runner remove claude --yes exited ${r.code}: ${commandOutput(r)}`);
}

/**
 * Restores the Owner's `count` Runner slots when nibfin-host has fewer or more of them, or its
 * service or link to the Worker is down, and also when `recorded` names a slot an earlier step
 * saw change. It uses the Owner's own commands: `runner remove claude` (after the slots were put
 * back on `claude`) ends nibfin-host and its key, `runner add claude --count <count>` installs and
 * registers it again, and the slots are put on the scripted provider (Proposal R8.27). Returns
 * the gaps it found before the restore, or undefined when there were none and nothing ran. A
 * failed step, or a gap still found after the restore, throws as run state naming each gap, what
 * was read and the step's own cause.
 */
export async function restoreOwnerSlots(
  host: RunnerHost,
  count: number,
  recorded: { slot: string; text: string }[] = [],
): Promise<SlotGaps | undefined> {
  const status = await readHostStatus(host.ghNibfin);
  const changed = [...new Set(recorded.map((r) => r.slot))].filter((slot) => slotsOf(count).includes(slot));
  const found = slotGaps(status, count);
  if (!found && !changed.length) return undefined;
  const gaps: SlotGaps = {
    ...(found ?? { missing: [], offline: [], foreign: [], extra: [], seen: hostText(status) }),
    recorded: changed,
  };
  host.log(`restoring the Owner's ${count} Runner slots through the CLI (${gapText(gaps)})`);
  try {
    await slotsToClaude(host);
    await removeClaudeSlots(host);
    const added = await host.ghNibfin(['runner', 'add', 'claude', '--count', String(count), '--yes']);
    if (added.code !== 0)
      throw new Error(`gh nibfin runner add claude --count ${count} --yes exited ${added.code}: ${commandOutput(added)}`);
    await setRunnerProvider(host, 'scripted', count);
    const left = slotGaps(await readHostStatus(host.ghNibfin), count);
    if (left) throw new Error(`still after the restore: ${gapText(left)}`);
  } catch (error) {
    const cause = (error instanceof Error ? error.message : String(error)).replace(/^run state: /, '');
    throw new Error(`run state: restoring the Owner's ${count} Runner slots (${gapText(gaps)}): ${cause}`, { cause: error });
  }
  host.log(`the Owner's ${count} Runner slots are served by nibfin-host again, on the scripted provider`);
  return gaps;
}
