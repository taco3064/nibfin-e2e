// Which Worker record the MCP views' newest finished job of an Issue is held to (Proposal R14.40).

interface Ended {
  stage?: unknown;
  result?: unknown;
  endedAt?: unknown;
}

// The views give end times in milliseconds and `gh nibfin status --json` in whole seconds with the
// fraction dropped, so records are ordered by the whole second.
const second = (at: unknown) => Math.floor(Date.parse(String(at)) / 1000);

/**
 * The records that ended in the newest whole second, in input order, as their order within it cannot
 * be told. A successful `route` job is left out: it only decides the next step and is no result of
 * the Issue's work. Empty when no other record remains.
 */
export function newestRecords<T extends Ended>(records: readonly T[]): T[] {
  const counted = records.filter((r) => !(r.stage === 'route' && r.result === 'success'));
  const newest = Math.max(...counted.map((r) => second(r.endedAt)));
  return counted.filter((r) => second(r.endedAt) === newest);
}
