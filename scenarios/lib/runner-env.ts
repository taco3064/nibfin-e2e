import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../../src/host/exec.ts';
import { runnerCount } from './github.ts';
import { localRunners, restartSlots, waitForIdleRunners } from './runners.ts';
import type { RunnerHost } from './runners.ts';
import { readMachine, shQuote, vmExec } from './vm.ts';

/** A Runner slot's directory (gh-nibfin docs: `${XDG_DATA_HOME:-~/.local/share}/nibfin/runners/<provider>-<n>`). */
export function runnerDir(env: Env, slot: string): string {
  const data = env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'share');
  return join(data, 'nibfin', 'runners', slot);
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

/** The `.env` key that chooses a Runner's provider; only the Runner's own `.env` sets it (Proposal R4.17). */
export const PROVIDER_KEY = 'NIBFIN_PROVIDER';

/** The providers the harness writes: the test-only `scripted` one (Proposal R8.26) and Claude for real-AI runs. */
export type SandboxProvider = 'scripted' | 'claude';

/** The value of the last `NIBFIN_PROVIDER=` line of a `.env` text, or undefined when it has none. */
export function providerOf(text: string): string | undefined {
  let value: string | undefined;
  for (const line of text.replace(/\r/g, '').split('\n'))
    if (line.startsWith(`${PROVIDER_KEY}=`)) value = line.slice(PROVIDER_KEY.length + 1).trim();
  return value;
}

const MARK = 'nibfin-e2e-provider';

/** A slot's `.env` path inside the podman machine VM, as a shell word: the same layout as on Linux (Proposal R5.10). */
const vmEnvFile = (slot: string) => `"\${XDG_DATA_HOME:-$HOME/.local/share}/nibfin/runners/"${shQuote(slot)}/.env`;

/**
 * Each slot's provider as its `.env` sets it: undefined when the file has no provider line.
 * A slot whose `.env` cannot be read throws naming it. Only the provider line leaves the
 * file: on Linux the text stays in memory, and inside the VM only that line is printed.
 */
export async function readProviders(host: RunnerHost, slots: string[]): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  if (host.platform !== 'windows') {
    for (const slot of slots) {
      const file = join(runnerDir(host.env, slot), '.env');
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        throw new Error(`run state: Runner ${slot}'s .env ${file} cannot be read: ${(error as Error).message}`, {
          cause: error,
        });
      }
      out.set(slot, providerOf(text));
    }
    return out;
  }
  const machine = await readMachine(host.exec);
  const script = slots
    .map(
      (slot) =>
        `f=${vmEnvFile(slot)}; if [ -r "$f" ]; then printf '%s %s %s\\n' ${MARK} ${shQuote(slot)} "$(grep '^${PROVIDER_KEY}=' "$f" | tail -n 1)"; else printf '%s %s -\\n' ${MARK} ${shQuote(slot)}; fi`,
    )
    .join('; ');
  const lines = (await vmExec(host.exec, machine.name, script)).replace(/\r/g, '').split('\n');
  for (const slot of slots) {
    // `<mark> <slot> <provider line>`, `<mark> <slot>` (with or without the trailing space) when
    // the file has no provider line, `<mark> <slot> -` when it cannot be read. Slots are
    // `claude-<n>`, so the name needs no escaping.
    const m = lines.map((l) => new RegExp(`^${MARK} ${slot}(?: (.*))?$`).exec(l)).find((x) => x !== null);
    const rest = m ? (m[1] ?? '').trim() : '-';
    if (rest === '-')
      throw new Error(`run state: Runner ${slot}'s .env cannot be read inside podman machine ${machine.name}`);
    out.set(slot, providerOf(rest));
  }
  return out;
}

/**
 * Sets `NIBFIN_PROVIDER=<provider>` in each slot's `.env` the way a host owner would (gh-nibfin
 * offers no `scripted` option, Proposal R8.26), keeping every other line, and restarts the slots
 * so their next Job uses it. It first waits until those Runners are online and idle, so no
 * running Job is cut off, and reads each `.env` back before the restart; a wrong value throws
 * as run state. `count` is how many Runners the host has (by default what the `nibfin` step added).
 */
export async function setRunnerProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  slots: string[],
  count: number = runnerCount(host.facts),
): Promise<void> {
  await waitForIdleRunners(host, count, slots);
  if (host.platform === 'windows') {
    const machine = await readMachine(host.exec);
    const line = shQuote(`${PROVIDER_KEY}=${provider}`);
    // Deletes the old line in place (sed -i keeps the file's mode) and appends the new one on a line of its own.
    const script = slots
      .map(
        (slot) =>
          `f=${vmEnvFile(slot)}; [ -w "$f" ] || { echo "$f is not writable" >&2; exit 3; }; sed -i '/^${PROVIDER_KEY}=/d' "$f" && { [ -z "$(tail -c 1 "$f")" ] || echo >> "$f"; } && printf '%s\\n' ${line} >> "$f" || exit 4`,
      )
      .join('; ');
    await vmExec(host.exec, machine.name, script);
  } else {
    for (const slot of slots) editRunnerEnv(host.env, slot, PROVIDER_KEY, provider);
  }
  const read = await readProviders(host, slots);
  const wrong = slots.filter((slot) => read.get(slot) !== provider);
  if (wrong.length)
    throw new Error(
      `run state: after setting ${PROVIDER_KEY}=${provider}, ${wrong.map((slot) => `Runner ${slot}'s .env has ${PROVIDER_KEY}=${read.get(slot) ?? 'none'}`).join('; ')} (Proposal R8.27)`,
    );
  await restartSlots(host, slots, count);
  host.log(`Runners ${slots.join(', ')} run with ${PROVIDER_KEY}=${provider}`);
}

/**
 * Reads the `.env` of every local Runner (the slots the execution sandbox lists, see
 * `localRunners`) and throws as run state naming each slot whose provider is not `provider`,
 * so no fixture Job runs on another provider by accident (Proposal R8.27).
 */
export async function requireProvider(
  host: RunnerHost,
  provider: SandboxProvider,
  count: number = runnerCount(host.facts),
): Promise<void> {
  const slots = (await localRunners(host.github, host.sandbox.execution, count)).map((r) => r.slot);
  const read = await readProviders(host, slots);
  const wrong = slots.filter((slot) => read.get(slot) !== provider);
  if (wrong.length)
    throw new Error(
      `run state: ${wrong.map((slot) => `Runner ${slot}'s .env has ${PROVIDER_KEY}=${read.get(slot) ?? 'none'}, expected ${provider}`).join('; ')} (Proposal R8.27)`,
    );
}
