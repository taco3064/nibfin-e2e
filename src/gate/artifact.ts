import { E2E_REPO } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { readZipEntry } from './zip.ts';

/** A workflow run's artifact as GitHub lists it. */
export interface Artifact {
  id?: number;
  name?: string;
  expired?: boolean;
}

/** The text of one file in an artifact of nibfin-e2e. */
export async function readArtifact(gh: GitHub, artifact: Artifact, file: string): Promise<string> {
  try {
    const { bytes } = await gh.downloadBytes(`/repos/${E2E_REPO}/actions/artifacts/${artifact.id}/zip`);
    return new TextDecoder('utf-8', { fatal: true }).decode(readZipEntry(bytes, file));
  } catch (error) {
    throw new Error(`cannot read artifact ${artifact.name}: ${(error as Error).message}`, { cause: error });
  }
}
