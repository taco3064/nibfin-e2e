// The waits of mcp-status and mcp-hosts for their fixture Issues to stop: they depend on the
// fixtures' own jobs in the Worker's list, and a timeout names the work that remained.
import { equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { kitFor } from '../../scenarios/lib/issue-kit.ts';
import { sandboxNames } from '../../scenarios/lib/issue-queue.ts';
import type { Kit } from '../../scenarios/lib/kit.ts';
import { quiet } from '../../scenarios/mcp/hosts.ts';
import { settle } from '../../scenarios/mcp/status.ts';
import { context, jobsHost, routes } from './fake.ts';
import type { HostShows } from './fake.ts';

const MIN = 60_000;
const SANDBOXES = { execution: 'o/exec', peer: 'o/peer' };
const issue = { number: 6, title: 't', state: 'open', labels: [{ name: 'scope' }, { name: 'pending' }] };
const failed = {
  repo: 'o/exec', issue: 6, stage: 'shape', host: 'desk-1', result: 'AGENT_RUN_FAILED',
  startedAt: '2026-11-26T10:00:00Z', endedAt: '2026-11-26T10:01:00Z',
};
const job = (more: Record<string, unknown> = {}) => ({ repo: 'o/exec', issue: 6, stage: 'repair', state: 'queued', ...more });
/** What the host shows when the fixture's Shape has failed and the Worker counts `queued` jobs. */
const shows = (queued: number, jobs?: object[]): HostShows => ({
  records: [failed],
  queued,
  ...(jobs === undefined ? {} : { worker: { jobs } }),
});

const unrelated = [
  job({ issue: 7, waiting: 'EARLIER_JOB' }),
  job({ repo: 'o/private', issue: 6, waiting: 'NO_FREE_SLOT' }),
];

/**
 * A run of one wait over `at`, which gives what the host shows after so many minutes. Only the wait's
 * own sleeps move the clock, each long enough that the observer reads anew without sleeping.
 */
async function waiting<T>(at: (min: number) => HostShows, wait: (ctx: ReturnType<typeof context>, host: Kit) => Promise<T>) {
  const start = Date.parse('2026-11-26T10:05:00Z');
  let now = start;
  const real = Date.now;
  Date.now = () => now;
  try {
    const f = routes({
      'GET /repos/o/exec/issues': [issue],
      'GET /repos/o/peer/issues': [],
      'GET /repos/o/exec/pulls': [],
      'GET /repos/o/peer/pulls': [],
      'GET /rate_limit': {},
    });
    const host = jobsHost(() => at((now - start) / MIN));
    const runner = { ...host, now: () => now, sleep: async (ms: number) => void (now += ms) } as unknown as Kit;
    const out = await wait(context(f.github, host), runner);
    return { out, min: (now - start) / MIN };
  } finally {
    Date.now = real;
  }
}

const settled = (at: (min: number) => HostShows) =>
  waiting(at, (ctx, host) =>
    settle(ctx, host, { key: 'failed', repo: 'o/exec', number: 6, stage: 'shape', labels: ['scope'] }, 0),
  );
const quieted = (at: (min: number) => HostShows) =>
  waiting(at, (ctx, host) => quiet(ctx, host, kitFor(ctx), sandboxNames(SANDBOXES), [6], 0, 10 * MIN));

test('unrelated queued work holds neither wait', async () => {
  const a = await settled(() => shows(2, unrelated));
  ok('records' in a.out, JSON.stringify(a.out));
  equal(a.min, 2);
  const b = await quieted(() => shows(2, unrelated));
  equal(b.out, undefined);
  equal(b.min, 1);
});

test('a successful route job after the failed one does not keep the wait going', async () => {
  const routed = { ...failed, stage: 'route', result: 'success', startedAt: failed.endedAt, endedAt: '2026-11-26T10:02:00Z' };
  const a = await settled(() => ({ records: [failed, routed], queued: 0 }));
  ok('records' in a.out, JSON.stringify(a.out));
  equal(a.min, 2);
  equal('records' in a.out ? a.out.records.length : 0, 2);
});

test("the fixture's own queued or running work holds both waits and is named apart from other work", async () => {
  for (const own of [job({ waiting: 'NO_FREE_SLOT' }), job({ state: 'running', host: 'other' })]) {
    const at = () => shows(2, [own, unrelated[1] as object]);
    const a = await settled(at);
    const why = 'why' in a.out ? a.out.why : '';
    match(why, /^it had not stopped with a failed job after 30 min; last read: .*beyond those nibfin-host runs or holds: (queued repair job of o\/exec#6, waiting "NO_FREE_SLOT"|running repair job of o\/exec#6, on other); the Worker's other work: queued repair job of <owner>\/another-repository#6/);
    const b = await quieted(at);
    match(b.out ?? '', /^jobs: none running or held; .*repair job of o\/exec#6.*another-repository#6/);
    ok(!`${why}${b.out}`.includes('o/private'));
  }
});

test('own work showing up during the hold period starts it again', async () => {
  // Gone again 1.6 minutes later, so the 2 minutes count from then.
  const a = await settled((min) => (min >= 1 && min < 2.6 ? shows(1, [job()]) : shows(0)));
  ok('records' in a.out, JSON.stringify(a.out));
  equal(a.min, 5);
});

test('a missing or short list and an unreadable queue are not an empty queue', async () => {
  const cases: [HostShows, RegExp][] = [
    [shows(1), /could not be read: the Worker counts 1 queued and 0 running job\(s\), but status gives no job list/],
    [shows(2, unrelated.slice(0, 1)), /could not be read: the job list names 1 of the 2 job\(s\)/],
    [
      { records: [failed], worker: { queue: undefined, queueError: { code: 'worker_unreachable', message: 'timed out' } } },
      /could not be read: the queue of the Nibfin Worker \S+ could not be read: worker_unreachable: timed out/,
    ],
  ];
  for (const [at, why] of cases) {
    const a = await settled(() => at);
    match('why' in a.out ? a.out.why : '', why);
    match((await quieted(() => at)).out ?? '', why);
  }
});
