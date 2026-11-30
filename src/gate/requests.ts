import { E2E_REPO, legMarker, runMarker } from '../host/config.ts';
import type { Subject } from './file.ts';
import type { RunEnv } from './report.ts';

/** The version of the requests file format; it changes only when a field changes meaning or goes away. */
export const REQUESTS_VERSION = 1;

/** The text of a leg-built request for one non-empty subset of its platforms. */
export interface LegText {
  platforms: string[];
  text: string;
}

/** One request the gate decided to file, as data (Proposal R13.4). */
export interface RequestEntry {
  title: string;
  /** Body of a new request, without markers. */
  body: string;
  /** Comment on an open request with the same title, when it differs from the body. */
  comment?: string;
  /**
   * For a failure built from leg results: its platforms, the leg marker the gate writes for each,
   * and the text for every non-empty subset of the platforms, so a filer that has already filed
   * some legs looks up the text for the rest.
   */
  legs?: { platforms: string[]; markers: Record<string, string>; texts: LegText[] };
}

/** The requests file `report --requests-out` writes: every request this run decided to file. */
export interface RequestsFile {
  version: typeof REQUESTS_VERSION;
  run: { id: string; attempt: number; url: string; marker: string };
  leg: { runner: string } | null;
  requests: RequestEntry[];
}

/**
 * Every non-empty subset of `items`, each in the order of `items`; ordered by size, then by the
 * positions of their items, so the single items come first and the whole list last.
 */
export function subsets<T>(items: readonly T[]): T[][] {
  const out: number[][] = [];
  const grow = (from: number, picked: number[]) => {
    for (let i = from; i < items.length; i++) {
      const next = [...picked, i];
      out.push(next);
      grow(i + 1, next);
    }
  };
  grow(0, []);
  out.sort((a, b) => a.length - b.length || compareIndices(a, b));
  return out.map((s) => s.map((i) => items[i] as T));
}

function compareIndices(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  return 0;
}

/**
 * The requests file for the subjects one report run would file, in filing order. Texts carry no
 * markers; `run.marker` and each `legs.markers` entry are the exact markers the gate's own filing adds.
 */
export function requestsFile(
  env: RunEnv,
  attempt: number,
  leg: { runner: string } | undefined,
  subjects: readonly Subject[],
): RequestsFile {
  return {
    version: REQUESTS_VERSION,
    run: {
      id: env.runId,
      attempt,
      url: `${env.serverUrl}/${E2E_REPO}/actions/runs/${env.runId}`,
      marker: runMarker(env.runId),
    },
    leg: leg ? { runner: leg.runner } : null,
    requests: subjects.map((s) => {
      const entry: RequestEntry = { title: s.title, body: s.body };
      if (s.comment !== undefined) entry.comment = s.comment;
      if (s.legs) {
        const { platforms, render } = s.legs;
        entry.legs = {
          platforms: [...platforms],
          markers: Object.fromEntries(platforms.map((p) => [p, legMarker(env.runId, p)])),
          texts: subsets(platforms).map((some) => ({ platforms: some, text: render(some) })),
        };
      }
      return entry;
    }),
  };
}
