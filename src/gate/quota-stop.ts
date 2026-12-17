/*
 * Reads the Cloudflare quota stop that the harness records in result.json (Proposal R8.40).
 * Result files are untrusted, so only the two strings the gate uses are taken, after a type check.
 */
import { cap } from './file.ts';

/** What the gate keeps of one result's quota stop. */
export interface QuotaStopRead {
  where: string;
  recovery: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The `quotaStop` key of a result file's text (already accepted by `validateResult`):
 * undefined when absent, its `where` and `recovery` when well formed, otherwise an error.
 */
export function readQuotaStop(text: string): QuotaStopRead | { error: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return { error: `unreadable result: ${(error as Error).message}` };
  }
  if (!isObject(value) || !('quotaStop' in value)) return undefined;
  const stop = value.quotaStop;
  if (!isObject(stop) || typeof stop.where !== 'string' || typeof stop.recovery !== 'string')
    return { error: 'quotaStop must be {where, recovery, …}' };
  return { where: stop.where, recovery: stop.recovery };
}

/** The gate's own reason text for the quota stops of a run, one part per stopped result. */
export function quotaReason(stops: { platform: string; where: string; recovery: string }[]): string {
  return stops
    .map(
      (s) =>
        `the Cloudflare quota is used up; it recovers ${cap(s.recovery, 200)} (reported by ${cap(s.where, 200)} on ${s.platform})`,
    )
    .join('; ');
}
