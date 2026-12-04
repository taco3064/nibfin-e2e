// Where `status` and the Dashboard take the Nibfin Worker from (Proposal R5.89, R5.90): nibfin-host's
// settings file and the owner's gist, as the harness reads them itself.
import type { GitHub } from '../../src/host/github.ts';
import { message } from './check.ts';
import type { Check } from './check.ts';
import { errorLine, sameUrl, workerRecords } from './host-status.ts';
import type { HostStatus } from './host-status.ts';
import type { HostSettings } from './runner-env.ts';
import { CLOUDFLARE_ENV_BLANK, readWorkerGist } from './worker-gist.ts';
import type { WorkerRecord } from './worker-gist.ts';

/** Every Cloudflare variable set empty, for a long-running child that must not use a Cloudflare credential. */
export const noCloudflareEnv = (): Record<string, string> => Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, '']));

/** Cuts every gist id to its start: the whole id is the link to a secret gist, and reasons can be public. */
export const shortGistIds = (text: string): string =>
  text.replace(/(?<![0-9a-z])([0-9a-f]{8})[0-9a-f]{12,}(?![0-9a-z])/gi, '$1…');

/** The Worker record in the owner's gist, or why it could not be read; an abort is thrown. */
export async function readGistRecord(
  github: GitHub,
  signal: AbortSignal,
): Promise<{ record: WorkerRecord } | { error: string }> {
  try {
    return { record: (await readWorkerGist(github)).record };
  } catch (error) {
    if (signal.aborted) throw error;
    return { error: shortGistIds(message(error)) };
  }
}

/** The settings file as it was read: its content, undefined without a file, or why it could not be read. */
export type SettingsRead = { value: HostSettings | undefined } | { error: string };

/** The Worker URL in nibfin-host's settings, or why there is none to compare with. */
export function settingsWorker(settings: SettingsRead): { url: string } | { error: string } {
  if ('error' in settings) return { error: settings.error };
  if (!settings.value) return { error: 'the file does not exist' };
  const { worker } = settings.value;
  return typeof worker === 'string' && worker ? { url: worker } : { error: 'it names no worker' };
}

/**
 * Judges that one status read the Worker through this machine's nibfin-host (Proposal R5.90): the
 * source is the host and the only Worker is the one in the settings file.
 */
export function judgeHostSource(c: Check, command: string, status: HostStatus, settings: SettingsRead): void {
  const fail = (problem: string) => c.fail('R5.90', `${command}: ${problem}`);
  const errors = [status.error, status.hostError].filter((e) => e !== undefined).map(errorLine);
  if (status.source !== 'host')
    fail(`nibfin.source is ${status.source ?? 'missing'}, expected host${errors.length ? ` (${errors.join(', ')})` : ''}`);
  const want = settingsWorker(settings);
  if ('error' in want) {
    fail(`nibfin.workers was not compared with nibfin-host's settings.json: ${want.error}`);
    return;
  }
  const [worker, ...more] = status.workers;
  if (!worker || more.length || !sameUrl(worker.url, want.url))
    fail(`nibfin.workers lists ${status.workers.map((w) => w.url).join(', ') || 'none'}, expected only ${want.url}, the worker in nibfin-host's settings.json`);
}

/** Judges that one status read the Workers' job records, which need the host key (Proposal R5.90). */
export function judgeRecordsRead(c: Check, command: string, status: HostStatus): void {
  for (const w of status.workers) {
    try {
      workerRecords(status, w);
    } catch (error) {
      c.fail('R5.90', `${command}: ${message(error)}`);
    }
  }
}
