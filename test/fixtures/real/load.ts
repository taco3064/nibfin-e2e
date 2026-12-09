import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Sample } from '../../../src/types.ts';

/** Where a fixture's samples came from: a recorded gate run, or provisionally from cited public sources. */
export type Recorded =
  | { run: string; artifact: string; ghNibfinCommit: string; replaced?: string[]; provisional?: undefined }
  | { provisional: true; from: string[]; note: string };

export interface RealSamples {
  recorded: Recorded;
  /** Values the tests need that no sample carries. */
  context: Record<string, string>;
  samples: Sample[];
  /** The sample of this name; throws, naming the file and the sample, when it is missing. */
  get(name: string): Sample;
}

/** Reads `test/fixtures/real/<scenarioId>.json`: samples in the shape of `result.json`, with where they came from. */
export function realSamples(scenarioId: string): RealSamples {
  const file = fileURLToPath(new URL(`${scenarioId}.json`, import.meta.url));
  const doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<RealSamples>;
  const samples = doc.samples;
  if (!Array.isArray(samples)) throw new Error(`${file}: samples is not an array`);
  for (const [i, s] of samples.entries())
    for (const key of ['name', 'source', 'text'] as const)
      if (typeof (s as Partial<Sample>)?.[key] !== 'string') throw new Error(`${file}: samples[${i}].${key} is not a string`);
  if (!doc.recorded || typeof doc.recorded !== 'object') throw new Error(`${file}: recorded is missing`);
  return {
    recorded: doc.recorded,
    context: doc.context ?? {},
    samples,
    get(name) {
      const s = samples.find((x) => x.name === name);
      if (!s) throw new Error(`${file}: the sample "${name}" is missing; refresh it as test/fixtures/real/README.md says`);
      return s;
    },
  };
}

/** The `context` value of that name, or a failure naming the file. */
export function contextOf(real: RealSamples, scenarioId: string, key: string): string {
  const v = real.context[key];
  if (typeof v !== 'string' || !v) throw new Error(`test/fixtures/real/${scenarioId}.json: context.${key} is missing`);
  return v;
}
