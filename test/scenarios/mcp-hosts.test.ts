// The mcp-hosts scenario (Proposal R14.21, R14.22): its judges, and its run on a fake Worker whose
// host status cannot show every slot on `scripted`, so it files nothing and judges the existing records.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  fixtureProblems,
  pageProblems,
  recentProblems,
  recordFieldProblems,
  repoListedProblem,
  shapeProblems,
  summaryProblems,
  totalsProblems,
  walkProblems,
} from '../../scenarios/mcp/hosts-checks.ts';
import type { FixtureAnswer, FixtureRef } from '../../scenarios/mcp/hosts-checks.ts';
import { mcpHosts } from '../../scenarios/mcp/hosts.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { RunContext } from '../../src/types.ts';

type Json = Record<string, unknown>;

/** A record of `o/exec`, `age` minutes old. */
function record(age: number, more: Json = {}): Json {
  const issue = (more.issue as number | undefined) ?? 1000 + age;
  return {
    repo: 'o/exec',
    issue,
    stage: 'shape',
    host: 'h',
    result: 'AGENT_RUN_FAILED',
    startedAt: new Date(Date.UTC(2026, 0, 2) - (age + 1) * 60_000).toISOString(),
    endedAt: new Date(Date.UTC(2026, 0, 2) - age * 60_000).toISOString(),
    issueUrl: `https://github.com/o/exec/issues/${issue}`,
    issueState: 'open',
    ...more,
  };
}

const answer = (records: Json[], more: Json = {}): Json => ({
  queue: { queued: 0, running: 0 },
  hosts: [],
  jobs: [],
  repos: [{ repo: 'O/Exec' }],
  summary: { success: 0, failed: records.length, ISSUE_CLOSED: 0 },
  recent: records.slice(0, 20),
  records,
  recordsTotal: records.length,
  ...more,
});

test('the answer holds the stations, queue, jobs, Repositories and records', () => {
  deepEqual(shapeProblems(answer([record(1)])), { problems: [], notReached: [] });
  match(shapeProblems({ statusError: { code: 'X' } }).problems.join(), /statusError \{"code":"X"\}/);
  const unread = shapeProblems(answer([], { repos: null, reposError: { code: 'Y' } }));
  deepEqual(unread.problems, []);
  match(unread.notReached.join(), /Repositories were not read.*Y/);
  equal(shapeProblems(answer([], { queue: { queued: -1 }, hosts: null })).problems.length, 3);
  equal(repoListedProblem(answer([]), 'o/exec'), undefined);
  match(String(repoListedProblem(answer([], { repos: [] }), 'o/exec')), /does not list o\/exec/);
});

test('the summary counts success, failed and ISSUE_CLOSED apart', () => {
  deepEqual(summaryProblems(answer([])), []);
  equal(summaryProblems(answer([], { summary: { success: 1, failed: '2' } })).length, 2);
  match(summaryProblems({}).join(), /no summary object/);
});

test('recent holds the newest 20 of all, newest first', () => {
  const records = Array.from({ length: 25 }, (_, i) => record(i, { result: 'success' }));
  const summary = { success: 25, failed: 0, ISSUE_CLOSED: 0 };
  deepEqual(recentProblems({ summary, recent: records.slice(0, 20) }), []);
  match(recentProblems({ summary, recent: records.slice(0, 19) }).join(), /19 recent record\(s\), expected 20/);
  match(recentProblems({ summary, recent: records.slice(0, 20).reverse() }).join(), /newest first/);
});

test('a page holds only matching records, and none is a success by default', () => {
  const one = (r: Json, filters = {}) => pageProblems(answer([r]), filters).join();
  match(one(record(1, { result: 'success' })), /success in the default list/);
  equal(one(record(1, { result: 'success' }), { repo: 'O/EXEC' }), '');
  match(one(record(1), { repo: 'o/peer' }), /is not of o\/peer/);
  match(one(record(1), { jobStage: 'deliver' }), /not of stage deliver/);
  equal(one(record(1), { result: 'failed' }), '');
  match(one(record(1, { result: 'ISSUE_CLOSED' }), { result: 'failed' }), /does not have the result failed/);
  match(one(record(1), { result: 'JOB_FAILED' }), /does not have the result JOB_FAILED/);
});

test('a page with a cursor has 50 records, and one without has all of them', () => {
  const fifty = Array.from({ length: 50 }, (_, i) => record(i));
  deepEqual(pageProblems(answer(fifty, { next: 'c', recordsTotal: 60 }), {}), []);
  match(pageProblems(answer(fifty.slice(1), { next: 'c' }), {}).join(), /after 49 record\(s\)/);
  match(pageProblems(answer(fifty.slice(1), { recordsTotal: 60 }), {}).join(), /without a next cursor/);
  deepEqual(pageProblems(answer(fifty.slice(1), { recordsTotal: 99 }), {}, false), []);
});

test('the filtered totals agree with the summary', () => {
  const summary = { success: 3, failed: 2, ISSUE_CLOSED: 1 };
  deepEqual(totalsProblems({ unfiltered: 3, success: 3, failed: 2, ISSUE_CLOSED: 1 }, summary), []);
  const wrong = totalsProblems({ unfiltered: 2, failed: 3 }, summary);
  equal(wrong.length, 2, wrong.join());
});

test('an Issue record has its URL and a state or an unread mark', () => {
  const of = (r: Json) => recordFieldProblems(r).map((p) => `${p.rule} ${p.problem}`).join('; ');
  equal(of(record(1)), '');
  equal(of(record(1, { issueState: 'closed', issueStateReason: null })), '');
  equal(of(record(1, { issueState: undefined, issueStateError: { code: 'X', message: 'm' } })), '');
  match(of(record(1, { issueUrl: 'https://github.com/o/exec/pull/1' })), /^R14.22 .*has issueUrl/);
  match(of(record(1, { issueStateError: { code: 'X', message: 'm' } })), /both issueState/);
  match(of(record(1, { issueState: 'closed' })), /^R14.21 .*issueStateReason absent/);
  match(of(record(1, { issueState: undefined })), /expected "open", "closed" or issueStateError/);
  const commit = { repo: 'o/exec', sha: 'abc', stage: 'review', result: 'success' };
  equal(of(commit), '');
  match(of({ ...commit, issueUrl: 'https://github.com/o/exec/issues/1' }), /names no Issue but has issueUrl/);
});

const stopped: FixtureRef = { result: 'ISSUE_CLOSED', repo: 'o/exec', issue: 7 };
const listed = (records: Json[], more: Partial<FixtureAnswer> = {}): FixtureAnswer => ({
  call: 'call',
  records,
  listed: true,
  whole: true,
  ...more,
});
const closedRecord = record(1, { issue: 7, result: 'ISSUE_CLOSED', issueState: 'closed', issueStateReason: 'not planned' });
const notPlanned = { state: 'closed', state_reason: 'not_planned' };

test("a fixture record's state and reason are those GitHub reads", () => {
  deepEqual(fixtureProblems([listed([closedRecord])], stopped, notPlanned), { problems: [], notReached: [] });
  const got = fixtureProblems([listed([closedRecord])], stopped, { state: 'closed', state_reason: 'completed' });
  equal(got.problems[0]?.rule, 'R14.21');
  match(String(got.problems[0]?.problem), /but GitHub reads closed with reason "completed"/);
});

test('a fixture record must be listed where its result belongs and nowhere else', () => {
  match(String(fixtureProblems([listed([])], stopped, notPlanned).problems[0]?.problem), /does not list a record/);
  equal(fixtureProblems([listed([], { whole: false })], stopped, notPlanned).notReached.length, 1);
  const extra = fixtureProblems([listed([closedRecord], { listed: false })], stopped, notPlanned);
  match(String(extra.problems[0]?.problem), /does not belong there/);
});

test('a failed fixture closed by the fallback is read as closed, and its ISSUE_CLOSED record is not its own', () => {
  const failed: FixtureRef = { result: 'failed', repo: 'o/exec', issue: 7 };
  const own = record(2, { issue: 7, issueState: 'closed', issueStateReason: 'not planned' });
  deepEqual(fixtureProblems([listed([closedRecord, own])], failed, notPlanned), { problems: [], notReached: [] });
  match(String(fixtureProblems([listed([closedRecord])], failed, notPlanned).problems[0]?.problem), /does not list/);
});

test('a fixture record whose state was not read is not reached', () => {
  const unread = { ...closedRecord, issueState: undefined, issueStateError: { code: 'X', message: 'm' } };
  const got = fixtureProblems([listed([unread])], stopped, notPlanned);
  deepEqual(got.problems, []);
  match(got.notReached.join(), /was not read/);
});

test('the walked pages are in order, end without a cursor and hold the total', () => {
  const pages: Json[] = [
    { records: [record(1), record(2)], next: 'c', recordsTotal: 3 },
    { records: [record(3)], recordsTotal: 3 },
  ];
  deepEqual(walkProblems(pages, false), { problems: [], notReached: [] });
  match(walkProblems([pages[0] as Json, { records: [record(0)] }], false).problems.join(), /newer than the last/);
  match(walkProblems([{ ...pages[0], recordsTotal: 2 }], false).problems.join(), /still names a next page/);
  match(walkProblems([{ ...pages[0], recordsTotal: 4 }, pages[1] as Json], false).problems.join(), /hold 3 record/);
  deepEqual(walkProblems([{ ...pages[0], recordsTotal: 4 }, pages[1] as Json], true), { problems: [], notReached: [] });
  match(walkProblems([pages[0] as Json, { records: [record(0)] }], true).problems.join(), /newer than the last/);
  match(walkProblems([{ records: [record(1)] }, pages[1] as Json], true).problems.join(), /no next cursor/);
});

/** `view_hosts` over `records` (newest first), filtered and paged as the Worker does. */
function hostsData(records: Json[], args: Json): Json {
  const { repo, jobStage, result, cursor } = args;
  const failed = (r: Json) => r.result !== 'success' && r.result !== 'ISSUE_CLOSED';
  const matching = records.filter((r) =>
    repo === undefined && jobStage === undefined && result === undefined
      ? r.result !== 'success'
      : (repo === undefined || r.repo === repo) &&
        (jobStage === undefined || r.stage === jobStage) &&
        (result === undefined || (result === 'failed' ? failed(r) : r.result === result)),
  );
  const from = Number(cursor ?? 0);
  return answer(matching.slice(from, from + 50), {
    summary: {
      success: records.filter((r) => r.result === 'success').length,
      failed: records.filter(failed).length,
      ISSUE_CLOSED: records.filter((r) => r.result === 'ISSUE_CLOSED').length,
    },
    recent: records.slice(0, 20),
    recordsTotal: matching.length,
    ...(from + 50 < matching.length ? { next: String(from + 50) } : {}),
  });
}

async function run(data: (args: Json) => Json) {
  const calls: Json[] = [];
  const host = {
    env: { E2E_APP_USER_TOKEN: 'ghu_secretsecretsecretsecretsecretsecret' },
    fetch: async (_url: URL, init: { body: string }) => {
      const sent = JSON.parse(init.body) as { id?: number; method: string; params?: { arguments?: Json } };
      if (sent.id === undefined) return new Response(null, { status: 202 });
      if (sent.method === 'tools/call') calls.push(sent.params?.arguments ?? {});
      const result =
        sent.method === 'initialize'
          ? { protocolVersion: '2025-06-18' }
          : sent.method === 'tools/list'
            ? { tools: [{ name: 'view_hosts' }] }
            : { structuredContent: data(sent.params?.arguments ?? {}) };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: sent.id, result }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  } as unknown as HostServices;
  // The GitHub client has no method, so a write would throw.
  const ctx = {
    signal: new AbortController().signal,
    sandbox: { execution: 'o/exec', peer: 'o/peer' },
    target: { platform: 'linux' },
    log: () => {},
    browserEnv: () => ({}),
    ghNibfin: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    secretValues: () => [],
    facts: () => undefined,
    github: {},
    ownerLogin: async () => 'o',
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
  } as unknown as RunContext;
  return { out: await mcpHosts(host).run(ctx), calls };
}

test('without scripted slots no fixture is filed, and the pages of the existing records are followed', async () => {
  const records = Array.from({ length: 70 }, (_, i) => record(i, i % 10 ? {} : { result: 'success' }));
  const { out, calls } = await run((args) => hostsData(records, args));
  match(out.reason, /^precondition not reached: no fixture Job was run: /);
  ok(calls.some((a) => a.cursor === '50' && a.org === 'o'), JSON.stringify(calls));
  ok(!out.reason.includes('page cursor was not exercised'), out.reason);
});

test('a summary that follows the filters fails, and too few records leave the cursor not exercised', async () => {
  const records = [record(1), record(2, { repo: 'o/private', issueUrl: 'https://github.com/o/private/issues/1002', result: 'success' })];
  const { out } = await run((args) => {
    const data = hostsData(records, args);
    return args.result === 'success' ? { ...data, summary: { success: 9, failed: 0, ISSUE_CLOSED: 0 } } : data;
  });
  match(out.reason, /^R14.22: view_hosts .*"result":"success".*but unfiltered it is/);
  match(out.reason, /following a page cursor was not exercised: the largest matching total was 2 /);
  ok(!out.reason.includes('o/private'), out.reason);
});

const seventy = Array.from({ length: 70 }, (_, i) => record(i, i % 10 ? {} : { result: 'success' }));
/** The calls from the first that follows a cursor on. */
const fromWalk = (calls: Json[]) => calls.slice(calls.findIndex((a) => a.cursor !== undefined));

test('a walk over a stable summary is read once and its count is judged', async () => {
  const { out, calls } = await run((args) => hostsData(seventy, args));
  deepEqual(fromWalk(calls), [{ org: 'o', cursor: '50' }, { org: 'o' }]);
  ok(!out.reason.includes('summary changed'), out.reason);
  const short = await run((args) => {
    const data = hostsData(seventy, args);
    return args.cursor === undefined ? data : { ...data, records: (data.records as Json[]).slice(1) };
  });
  match(short.out.reason, /the pages hold 62 record\(s\), but the first gave recordsTotal 63/);
});

test('a summary that moves during the first walk only is walked again from the first page', async () => {
  let walked = false;
  let moved = false;
  const { out, calls } = await run((args) => {
    const data = hostsData(seventy, args);
    if (args.cursor !== undefined) walked = true;
    else if (walked && !moved) {
      moved = true;
      return { ...data, summary: { success: 8, failed: 63, ISSUE_CLOSED: 0 } };
    }
    return data;
  });
  const walk = [{ org: 'o', cursor: '50' }, { org: 'o' }];
  deepEqual(fromWalk(calls), [...walk, { org: 'o' }, ...walk]);
  ok(!out.reason.includes('walk'), out.reason);
});

test('a summary that moves during every walk is noted, not a precondition of the walk', async () => {
  const served: string[] = [];
  const { out, calls } = await run((args) => {
    const data = hostsData(seventy, args);
    if (Object.keys(args).join() !== 'org') return data;
    const summary = { success: 7 + served.length, failed: 63, ISSUE_CLOSED: 0 };
    served.push(JSON.stringify(summary));
    return { ...data, summary };
  });
  equal(calls.filter((a) => a.cursor !== undefined).length, 3);
  const [verdict, note] = out.reason.split('; note: ') as [string, string];
  ok(!verdict.includes('walk'), out.reason);
  const walkNote =
    'view_hosts {"org":"o"}: the walked count was not compared with recordsTotal: the summary changed during each of ' +
    `3 walks, last from ${served.at(-2)} to ${served.at(-1)}`;
  ok(note.includes(walkNote), out.reason);
});

test('a walk out of order fails on its first try', async () => {
  const { out, calls } = await run((args) => {
    const data = hostsData(seventy, args);
    if (args.cursor === undefined) return data;
    return { ...data, records: [record(-5), ...(data.records as Json[]).slice(1)] };
  });
  match(out.reason, /R14\.22: view_hosts \{"org":"o"\}: page 2 starts with .*newer than the last/);
  equal(calls.filter((a) => a.cursor !== undefined).length, 1);
});
