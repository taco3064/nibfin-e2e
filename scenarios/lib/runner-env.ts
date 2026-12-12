import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Env } from '../../src/host/exec.ts';
import type { Outcome } from '../../src/types.ts';
import { runnerCount, whoami } from './github.ts';
import { commandOutput, hostText, providerProblem, readHostStatus } from './host-status.ts';
import { message } from './kit.ts';
import { gapText, hostContainer, profileSuffix, restartHost, slotGaps, slotsOf, waitForIdleRunners } from './runners.ts';
import type { ProviderRestart, RunnerHost, SlotGaps } from './runners.ts';
import { readMachine, shQuote, vmExec } from './vm.ts';

/** Nibfin's data folder on the host (gh-nibfin docs: `${XDG_DATA_HOME:-~/.local/share}/nibfin`). */
const dataDir = (env: Env) =>
  join(env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'share'), 'nibfin');

/** The providers the harness writes: the test-only `scripted` one (Proposal R8.26) and Claude for real-AI runs. */
export type SandboxProvider = 'scripted' | 'claude';

/**
 * nibfin-host's `settings.json`, which it reads once at its start. The harness writes the station
 * form: one top-level `slots`, the concurrent jobs every provider shares, and a `providers` object
 * that names the station's providers. It changes only `slots`, `providers`,
 * `providers.<p>.model` (the Runner's NIBFIN_MODEL, Proposal R6.26),
 * `jobMemory` (the station's estimate of what one job needs, R6.3) and `image` (the state before an upgrade, R5.38).
 */
export type HostSettings = Record<string, unknown>;

const isObject = (v: unknown): v is HostSettings => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A provider's entry without the job count of its own that the earlier form gave it (Proposal R5.105). */
function entryOf(p: HostSettings | undefined): HostSettings {
  const next = { ...p };
  delete next.slots;
  return next;
}

/** The settings of a station with `count` concurrent jobs on `provider` alone; every other key and the model are kept. */
export function withProviderSlots(settings: HostSettings, provider: SandboxProvider, count: number): HostSettings {
  return { ...settings, slots: count, providers: { [provider]: entryOf(providersOf(settings)[provider]) } };
}

/** The settings with `model` as the provider's model, or without one when it is undefined; everything else and the order kept. */
export function withModel(settings: HostSettings, provider: SandboxProvider, model: string | undefined): HostSettings {
  const providers = providersOf(settings);
  const current = providers[provider];
  if (!current) throw new Error(`nibfin-host's settings.json has no provider ${provider}`);
  const next = { ...current };
  if (model === undefined) delete next.model;
  else next.model = model;
  return { ...settings, providers: { ...providers, [provider]: next } };
}

/**
 * The settings with `jobMemory` set: what one job is expected to need, which Core checks before it
 * runs an agent (R6.3). Everything else and the order kept; the input is not changed.
 */
export function withJobMemory(settings: HostSettings, size: string): HostSettings {
  return { ...settings, jobMemory: size };
}

/** The settings with another image in place of the one they name; everything else and the order kept. */
export function withImage(settings: HostSettings, image: string): HostSettings {
  if (typeof settings.image !== 'string') throw new Error("nibfin-host's settings.json names no image to replace");
  return { ...settings, image };
}

function providersOf(settings: HostSettings): Record<string, HostSettings> {
  const p = settings.providers;
  if (!isObject(p) || !Object.values(p).every(isObject))
    throw new Error("nibfin-host's settings.json has no providers object");
  return p as Record<string, HostSettings>;
}

const MARK = 'nibfin-e2e-settings';

/**
 * The directory of the user's nibfin-host on the host (gh-nibfin docs, "nibfin-host"), of the test
 * profile's set when one is given (Proposal R8.30).
 */
export const hostDir = (env: Env, userId: number, profile?: string) =>
  join(dataDir(env), 'host', `${userId}${profileSuffix(profile)}`);

/** The same settings file inside the podman machine VM, as a shell word (Proposal R5.10). */
const vmSettings = (userId: number, profile?: string) =>
  `"\${XDG_DATA_HOME:-$HOME/.local/share}/nibfin/host/${userId}${profileSuffix(profile)}/settings.json"`;

/**
 * The settings of the user's nibfin-host, or undefined when the file does not exist. Inside the
 * VM the text is printed as base64 on a marked line, so nothing a login shell prints is read as
 * part of it. Only this file is read, never the `host-key` beside it.
 */
export async function readSettings(host: RunnerHost, userId: number): Promise<HostSettings | undefined> {
  const name = hostContainer(userId, host.profile); // Also refuses an id that cannot form a path.
  let where: string;
  let text: string;
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    where = `settings.json of ${name} inside podman machine ${machine.name}`;
    const out = await vmExec(
      host.exec,
      machine.name,
      `f=${vmSettings(userId, host.profile)}; if [ -e "$f" ]; then b=$(base64 -w0 "$f") || exit 3; printf '%s %s\\n' ${MARK} "$b"; else printf '%s -\\n' ${MARK}; fi`,
    );
    const line = out.replace(/\r/g, '').split('\n').find((l) => l.startsWith(`${MARK} `));
    if (line === undefined) throw new Error(`${where}: the read printed no ${MARK} line`);
    const value = line.slice(MARK.length + 1).trim();
    if (value === '-') return undefined;
    text = Buffer.from(value, 'base64').toString('utf8');
  } else {
    where = join(hostDir(host.env, userId, host.profile), 'settings.json');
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
export async function writeSettings(host: RunnerHost, userId: number, settings: HostSettings): Promise<void> {
  const text = JSON.stringify(settings, null, 2) + '\n';
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    await vmExec(
      host.exec,
      machine.name,
      `umask 077; f=${vmSettings(userId, host.profile)}; t="$f.e2e"; rm -f "$t"; printf %s ${shQuote(Buffer.from(text).toString('base64'))} | base64 -d > "$t" && mv -f "$t" "$f" || { rm -f "$t"; exit 4; }`,
    );
  } else if (host.files) {
    const file = join(hostDir(host.env, userId, host.profile), 'settings.json');
    try {
      await host.files.replace(file, text);
    } catch (error) {
      throw new Error(`${file} cannot be written: ${(error as Error).message}`, { cause: error });
    }
  } else {
    const file = join(hostDir(host.env, userId, host.profile), 'settings.json');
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
    throw new Error(`settings.json of ${hostContainer(userId, host.profile)} reads back different from what was written`);
}

/** The settings of this host's nibfin-host and its user id; a host without the file throws as run state. */
async function currentSettings(host: RunnerHost): Promise<{ id: number; settings: HostSettings }> {
  const { id } = await whoami(host.github);
  const settings = await readSettings(host, id);
  if (!settings) throw new Error(`run state: ${hostContainer(id, host.profile)} has no settings.json, so its provider cannot be set`);
  return { id, settings };
}

/**
 * Changes the settings of this host's nibfin-host and restarts it, as it reads them only at its
 * start (Proposal R6.26). It first waits until all `count` slots are idle, so no job of an earlier
 * fixture starts under the new settings, and it reads the written file back. It restarts also when
 * the change leaves the file as it was, because an earlier write may not have been loaded.
 */
export async function changeHostSettings(
  host: RunnerHost,
  change: (settings: HostSettings) => HostSettings,
  count: number = runnerCount(host.facts),
): Promise<Pick<ProviderRestart, 'restartedAt' | 'settledAt'>> {
  await waitForIdleRunners(host, count);
  const { id, settings } = await currentSettings(host);
  await writeSettings(host, id, change(settings));
  return restartHost(host);
}

/**
 * Runs a scenario body that may change nibfin-host's settings, and puts its `slots`, `providers` and
 * `jobMemory` back as they were before it, whether it passed, failed or threw. The old values are
 * written and the restart is issued before anything is waited for, so a scenario cut off by its
 * time limit, whose waits all reject, restores them too. The restart is issued also when the file
 * already has the old values, because the running nibfin-host may have loaded others. Then it waits
 * for the new connection and for idle slots. A failed restore fails the scenario as run state and
 * keeps the body's own failure in the reason, and a thrown one also as the cause.
 */
export async function withRestoredSettings(host: RunnerHost, body: () => Promise<Outcome>): Promise<Outcome> {
  const { settings: before } = await currentSettings(host);
  let result: { outcome: Outcome } | { error: unknown };
  try {
    result = { outcome: await body() };
  } catch (error) {
    result = { error };
  }
  let problem: string | undefined;
  try {
    const { id, settings: now } = await currentSettings(host);
    const old: HostSettings = { ...now, slots: before.slots, providers: before.providers, jobMemory: before.jobMemory };
    if (before.slots === undefined) delete old.slots;
    if (before.jobMemory === undefined) delete old.jobMemory;
    await writeSettings(host, id, old);
    const restart = await restartHost(host);
    await waitForIdleRunners(host);
    host.log(`nibfin-host's job count, providers and job memory are as before the scenario (restarted at ${restart.restartedAt}, connected at ${restart.settledAt})`);
  } catch (error) {
    problem = `run state: restoring nibfin-host's settings failed: ${message(error).replace(/^run state: /, '')}`;
  }
  if ('error' in result) {
    if (problem === undefined) throw result.error;
    throw new Error(`${problem}; the scenario had also failed: ${message(result.error)}`, { cause: result.error });
  }
  if (problem === undefined) return result.outcome;
  const { status, reason } = result.outcome;
  return { status: 'failed', reason: status === 'failed' ? `${problem}; the scenario had also failed: ${reason}` : problem };
}

/**
 * Writes the station's provider setting without a restart, for a nibfin-host that is installed but
 * not started yet: it loads the file when it starts.
 */
export async function writeStationProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  count: number = runnerCount(host.facts),
): Promise<void> {
  const { id, settings } = await currentSettings(host);
  await writeSettings(host, id, withProviderSlots(settings, provider, count));
}

/**
 * Puts every slot of this host's nibfin-host on `provider` (gh-nibfin offers no `scripted` option,
 * Proposal R8.26; this file is the Runner's provider setting, R4.17) and restarts nibfin-host so
 * its next job uses it (see `changeHostSettings`; `count` is what the `nibfin` step added by default),
 * and checks the slots after the restart. Returns when the restart was issued and when nibfin-host
 * was connected again.
 */
export async function setRunnerProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  count: number = runnerCount(host.facts),
): Promise<ProviderRestart> {
  const restart = await changeHostSettings(host, (s) => withProviderSlots(s, provider, count), count);
  await requireProvider(host, provider, count);
  host.log(
    `the ${count} Runner slots run on ${provider} (nibfin-host restarted at ${restart.restartedAt}, connected at ${restart.settledAt})`,
  );
  return { provider, slots: slotsOf(count), ...restart };
}

/**
 * Runs `body` with every slot of this host's nibfin-host on `claude` (Proposal R8.27: real-AI smoke
 * scenarios such as login run on real Claude; R5.34: the CLI offers login only when the host has a
 * Runner of that provider) and puts the `providers` and `jobMemory` back afterwards, whether the body
 * returned, failed or threw (see `withRestoredSettings`). The caller checks that the slots start on
 * the provider it expects to restore. When the claude slots cannot be put in place the body does not
 * run and the failure is run state naming what was read. The body's own error passes through
 * unchanged; a failed restore throws as run state with the body's failure kept in its reason.
 */
export async function withClaudeSlots(host: RunnerHost, body: () => Promise<string>): Promise<string> {
  const outcome = await withRestoredSettings(host, async () => {
    try {
      await setRunnerProvider(host, 'claude');
    } catch (error) {
      throw new Error(
        `run state: no claude Runner slot could be put in place (Proposal R5.34): ${message(error).replace(/^run state: /, '')}`,
        { cause: error },
      );
    }
    return { status: 'passed', reason: await body() };
  });
  if (outcome.status === 'failed') throw new Error(outcome.reason);
  return outcome.reason;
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

/** The job count the settings give: the station's, or the sum of the providers' own (Proposal R5.105). */
function jobCount(settings: HostSettings): number {
  const providers = Object.values(providersOf(settings));
  if (!providers.length) return 0;
  if (typeof settings.slots === 'number') return settings.slots;
  return providers.reduce((n, p) => n + (typeof p.slots === 'number' ? p.slots : 0), 0);
}

/**
 * Moves the station in the settings file to `claude` without a restart, keeping `scripted` beside
 * it when `keepScripted` is above 0. A following `station remove claude` then finds it: it answers
 * `no_stations` for a station that has only `scripted` and would leave nibfin-host and its key behind.
 * The running nibfin-host keeps its settings until `station remove` restarts it. When that removes the
 * station's last provider, no job runs on Claude in between. A missing file, or no job count, is
 * skipped; more jobs to keep than the file has is an error.
 */
export async function slotsToClaude(host: RunnerHost, keepScripted = 0): Promise<void> {
  const { id } = await whoami(host.github);
  const settings = await readSettings(host, id);
  const total = settings ? jobCount(settings) : 0;
  if (!Number.isInteger(keepScripted) || keepScripted < 0 || keepScripted > total)
    throw new Error(`cannot keep ${keepScripted} slot(s) on scripted: the settings of ${hostContainer(id, host.profile)} have ${total} slot(s)`);
  if (!settings || total === 0) return;
  const next = withProviderSlots(settings, 'claude', total);
  if (keepScripted > 0) providersOf(next).scripted = entryOf(providersOf(settings).scripted);
  await writeSettings(host, id, next);
}

/** Takes `claude` off the station with the Owner's own command; `no_stations` means there was none left. */
export async function removeClaudeSlots(host: RunnerHost): Promise<void> {
  const r = await host.ghNibfin(['station', 'remove', 'claude', '--yes']);
  if (r.code !== 0 && !/\bno_stations\b/.test(r.stdout + r.stderr))
    throw new Error(`gh nibfin station remove claude --yes exited ${r.code}: ${commandOutput(r)}`);
}

/**
 * Restores the Owner's `count` Runner slots when nibfin-host has fewer or more of them, or its
 * service or link to the Worker is down. It uses the Owner's own commands: `station remove claude` (after the station was put
 * back on `claude`) ends nibfin-host and its key, `station add claude --jobs <count>` installs and
 * registers it again after the gate's Claude login is written back into the login volume when it
 * holds none (station add would otherwise wait for a login code), and the station is put on the scripted provider (Proposal R8.27). Returns
 * the gaps it found before the restore, or undefined when there were none and nothing ran. A
 * failed step, or a gap still found after the restore, throws as run state naming each gap, what
 * was read and the step's own cause.
 */
export async function restoreOwnerSlots(host: RunnerHost, count: number): Promise<SlotGaps | undefined> {
  const gaps = slotGaps(await readHostStatus(host.ghNibfin), count);
  if (!gaps) return undefined;
  host.log(`restoring the Owner's ${count} Runner slots through the CLI (${gapText(gaps)})`);
  try {
    await slotsToClaude(host);
    await removeClaudeSlots(host);
    // `station remove --delete-login` removes the login volume; without a login station add would
    // start the provider login and wait for a code, so the gate's login is written back first.
    if (!host.claudeLogin) throw new Error('the Claude login cannot be written back on this host');
    try {
      const written = await host.claudeLogin();
      host.log(
        written === undefined
          ? 'the Claude login is in nibfin-home-claude: nothing written before station add'
          : `wrote the Claude login back before station add: ${written}`,
      );
    } catch (error) {
      throw new Error(
        `writing the Claude login back to nibfin-home-claude before station add failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const added = await host.ghNibfin(['station', 'add', 'claude', '--jobs', String(count), '--yes']);
    if (added.code !== 0)
      throw new Error(`gh nibfin station add claude --jobs ${count} --yes exited ${added.code}: ${commandOutput(added)}`);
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
