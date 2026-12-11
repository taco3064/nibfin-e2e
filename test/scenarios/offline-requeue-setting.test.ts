// offline-requeue-setting over a fake host, Worker and GitHub: which text counts as the sandbox's
// diagnostic, how each phase is judged, which names a reason may hold and what the cleanup leaves.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsonMatches, offlineRequeueSetting, repositoriesIn, textMatches } from '../../scenarios/offline-requeue-setting.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { BASE_TREE, EXEC, PEER, contextOf, mainFiles, setup } from './kit.ts';

const BOX = 'o/box';
const SAYS = 'offlineRequeueMinutes must be a positive integer';

test('repositoriesIn: a name is matched whole, without case, and may end a sentence or carry an Issue number', () => {
  deepEqual(repositoriesIn('in O/Box.', 'o'), [BOX]);
  deepEqual(repositoriesIn('o/box#12 and https://github.com/o/box/blob/main/.nibfin/settings.json', 'o'), [BOX]);
  deepEqual(repositoriesIn('o/box-peer', 'o'), ['o/box-peer']);
  deepEqual(repositoriesIn('friend/thing, ghcr.io/o/nibfin and a positive integer/number', 'o', new Set(['friend/thing'])), ['friend/thing']);
});

test('jsonMatches: the diagnostic is attributed through the string, the object around it or its key', () => {
  for (const data of [
    { repos: [{ repo: BOX, diagnostics: [SAYS] }] },
    { nibfin: { diagnostics: [{ message: `${SAYS} in ${BOX}.` }] } },
    { nibfin: { diagnostics: [{ repository: BOX, message: SAYS }] } },
    { diagnostics: { [BOX]: [{ message: SAYS }] } },
    { diagnostics: { [BOX]: SAYS } },
    { repo: `github.com/${BOX}`, diagnostics: [{ message: SAYS }] },
  ])
    equal(jsonMatches(data, BOX).mine.length, 1, JSON.stringify(data));
});

test('jsonMatches: a title, another repository, an unattributed string and a field showing the value are not the diagnostic', () => {
  for (const data of [
    { repos: [{ repo: BOX, issues: [{ title: SAYS }] }] },
    { repos: [{ repo: 'o/box-peer', diagnostics: [SAYS] }] },
    { repos: [{ repo: 'friend/thing', diagnostics: [SAYS] }, { repo: BOX }] },
    { repo: BOX, diagnostics: [{ message: `${SAYS} in o/box-peer` }] },
    { repos: [{ repo: BOX, settings: { offlineRequeueMinutes: '30' } }] },
    { nibfin: { diagnostics: [SAYS] }, repos: [{ repo: BOX }] },
    { repos: [{ repo: BOX, note: 'offlineRequeueMinutesX' }] },
  ])
    deepEqual(jsonMatches(data, BOX).mine, [], JSON.stringify(data));
  deepEqual(jsonMatches({ nibfin: { diagnostics: [SAYS] } }, BOX), { mine: [], below: [SAYS], others: 0 });
  deepEqual(jsonMatches({ repos: [{ repo: 'o/other', note: SAYS }] }, BOX), { mine: [], below: [], others: 1 });
});

test('textMatches: a line is attributed by itself or by the nearest less indented line that names a repository', () => {
  equal(textMatches(`${BOX}: ${SAYS}`, BOX).mine.length, 1);
  equal(textMatches(`${BOX}  ADMIN\n  warning\n    ${SAYS}`, BOX).mine.length, 1);
  deepEqual(textMatches(`${BOX}\no/box-peer\n  ${SAYS}`, BOX).mine, []);
  deepEqual(textMatches(`${BOX}\n  ${SAYS} (o/box-peer)`, BOX).mine, []);
  deepEqual(textMatches(`friend/thing\n  ${SAYS}`, BOX, new Set(['friend/thing'])).mine, []);
  deepEqual(textMatches(`${BOX}\n${SAYS}`, BOX), { mine: [], below: [], others: 1 });
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const OTHER = 'o/secret-plan';

/** A product that shows the diagnostic for what main holds; each hook changes one thing. */
function harness() {
  const h = setup();
  const ctx = contextOf(h);
  const schema = (s: unknown) => {
    mkdirSync(ctx.workPath('gh-nibfin', 'schema'), { recursive: true });
    writeFileSync(ctx.workPath('gh-nibfin', 'schema', 'status.schema.json'), JSON.stringify(s));
  };
  schema({ type: 'object', required: ['nibfin', 'host'], properties: { nibfin: {}, host: {}, schemaVersion: {}, repos: {} } });
  const config = () => mainFiles(h, EXEC)?.get('.nibfin/settings.json')?.content;
  const invalid = () => {
    const text = config();
    if (text === undefined) return false;
    const v = (JSON.parse(text) as Json).offlineRequeueMinutes;
    return !(Number.isInteger(v) && v > 0);
  };
  const hooks: {
    /** Whether each output has the diagnostic. */
    shows: () => { json: boolean; text: boolean };
    view: (v: Json) => void;
    text: (lines: string[]) => string[];
    status: (args: string[]) => ExecResult | undefined;
    result: string;
    jobs: boolean;
  } = { shows: () => ({ json: invalid(), text: invalid() }), view: () => {}, text: (l) => l, status: () => undefined, result: 'success', jobs: true };
  /** The `.nibfin/settings.json` on main when each fixture Issue got its job. */
  const written: (string | undefined)[] = [];
  const route = () => {
    for (const i of h.repo(EXEC).issues) {
      if (!hooks.jobs || (i.state ?? 'open') !== 'open' || h.nibfin.records.some((r) => r.issue === i.number)) continue;
      written.push(config());
      const at = new Date(h.kit.now()).toISOString();
      h.nibfin.records.push({ repo: EXEC, issue: i.number, stage: 'route', host: h.nibfin.name, startedAt: at, endedAt: at, result: hooks.result });
    }
  };
  const kit = {
    ...h.kit,
    ghNibfin: async (args: string[]) => {
      const replaced = hooks.status(args);
      if (replaced) return replaced;
      if (args[0] !== 'status') return h.kit.ghNibfin(args);
      route();
      const shows = hooks.shows();
      if (args.includes('--json')) {
        const v = structuredClone(h.nibfin.status()) as Json;
        v.repos = [
          { repo: EXEC, issues: [], ...(shows.json ? { diagnostics: [{ message: SAYS }] } : {}) },
          { repo: OTHER, issues: [{ title: 'Document offlineRequeueMinutes' }] },
        ];
        hooks.view(v);
        return { code: 0, stdout: JSON.stringify(v), stderr: '' };
      }
      const lines = [EXEC, ...(shows.text ? [`  ! ${SAYS}`] : []), OTHER, '  #3 Document offlineRequeueMinutes'];
      return { code: 0, stdout: hooks.text(lines).join('\n'), stderr: '' };
    },
  };
  const run = async () => {
    const out = await offlineRequeueSetting(() => kit).run(ctx);
    for (const said of [out.reason, ...h.logs]) ok(!/secret-plan|hidden-thing|Document offline/i.test(said), said);
    return out;
  };
  const clean = () => {
    deepEqual(h.repo(EXEC).issues.filter((i) => i.state !== 'closed'), []);
    const head = h.repo(EXEC).commits.get(h.repo(EXEC).branches.get('main') ?? '');
    equal(head?.tree, BASE_TREE);
  };
  return { h, hooks, written, run, clean, schema, invalid };
}

test('offline-requeue-setting: passes through the three values, naming each with its commit and job', async () => {
  const t = harness();
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
  deepEqual(t.written.map((x) => JSON.parse(x as string)), [{ offlineRequeueMinutes: 0 }, { offlineRequeueMinutes: 90 }, { offlineRequeueMinutes: '30' }]);
  for (const value of ['0', '90', '"30"'])
    match(out.reason, new RegExp(`offlineRequeueMinutes ${value} on main at commit \\S+, Issue o/exec#\\d+, route job`));
  const issues = t.h.repo(EXEC).issues;
  equal(issues.length, 3);
  for (const i of issues) {
    deepEqual(i.labels, ['scope', 'pause']);
    ok(!i.title?.includes('offlineRequeueMinutes'), i.title);
  }
  t.clean();
});

test('offline-requeue-setting: a job that ends in a rejection is enough to go on', async () => {
  const t = harness();
  t.hooks.result = 'config_invalid';
  const out = await t.run();
  equal(out.status, 'passed', out.reason);
});

test('offline-requeue-setting: without a diagnostic it fails for R7.14 in phase 1 and the others do not run', async () => {
  const t = harness();
  t.hooks.shows = () => ({ json: false, text: false });
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^R7\.14: phase 1 \(offlineRequeueMinutes 0 on main at commit .*gh nibfin status --json and the text output of gh nibfin status showed no diagnostic of the sandbox naming the setting after 600 s/);
  match(out.reason, /phase 2 \(90\) and phase 3 \("30"\) did not run/);
  match(out.reason, /1 other match\(es\) of the setting, not quoted/);
  equal(t.h.repo(EXEC).issues.length, 1);
  t.clean();
});

test('offline-requeue-setting: a diagnostic in only one output fails and names the other', async () => {
  const t = harness();
  t.hooks.shows = () => ({ json: t.invalid(), text: false });
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /: the text output of gh nibfin status showed no diagnostic/);
  match(out.reason, /gh nibfin status --json showed the sandbox's "offlineRequeueMinutes must be a positive integer"/);
});

test('offline-requeue-setting: a diagnostic that stays for the valid value fails phase 2', async () => {
  const t = harness();
  t.hooks.shows = () => ({ json: true, text: true });
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^R7\.14: phase 2 \(offlineRequeueMinutes 90 .*shows a diagnostic about the setting for a valid value/);
  match(out.reason, /phase 3 \("30"\) did not run/);
  t.clean();
});

test("offline-requeue-setting: the peer's diagnostic is not the sandbox's, and one below nibfin is quoted without other names", async () => {
  const t = harness();
  t.hooks.shows = () => ({ json: false, text: false });
  t.hooks.view = (v) => {
    v.repos.push({ repo: PEER, diagnostics: [SAYS] });
    v.nibfin.diagnostics = [`${SAYS} somewhere, see ${OTHER}`, { repo: 'friend/hidden-thing', message: SAYS }];
  };
  t.hooks.text = (l) => [...l, PEER, `  ${SAYS}`];
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /showed no diagnostic of the sandbox/);
  match(out.reason, /below nibfin or host/);
});

test('offline-requeue-setting: a repository the JSON names only as a key is redacted in quoted strings', async () => {
  const t = harness();
  t.hooks.shows = () => ({ json: false, text: false });
  t.hooks.view = (v) => {
    v.nibfin.diagnostics = { 'friend/hidden-thing': [`friend/hidden-thing: ${SAYS}`] };
  };
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /below nibfin or host, not attributed to the sandbox: "<owner>\/another-repository: offlineRequeueMinutes/);
});

test('offline-requeue-setting: schema errors name no other repository through a JSON Pointer', async () => {
  const t = harness();
  const message = { type: 'object', properties: { message: { type: 'string' } } };
  t.schema({ type: 'object', properties: { nibfin: {}, host: {}, schemaVersion: {}, repos: {}, diagnostics: { type: 'object', additionalProperties: message } } });
  t.hooks.view = (v) => {
    v.diagnostics = { 'o/secret-plan': { message: 1 }, 'friend/hidden-thing': { message: 1 } };
  };
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /does not match status\.schema\.json: \/diagnostics\/<owner>\/another-repository\/message must be string/);
  ok(!out.reason.includes('~1'), out.reason);
});

test('offline-requeue-setting: JSON that does not match the schema fails R7.14 and the run goes on', async () => {
  const t = harness();
  t.schema({ type: 'object', properties: { nibfin: {}, host: {}, schemaVersion: {} }, additionalProperties: false });
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /R7\.14: phase 3 .*does not match status\.schema\.json/);
});

test('offline-requeue-setting: an unreadable Worker is never "no diagnostic"', async () => {
  for (const from of [0, 90]) {
    const t = harness();
    let reads = 0;
    t.hooks.view = (v) => {
      const text = mainFiles(t.h, EXEC)?.get('.nibfin/settings.json')?.content;
      // The first read while main holds the value finds the phase's job; every later one fails.
      if (text && (JSON.parse(text) as Json).offlineRequeueMinutes === from && ++reads > 1)
        v.nibfin.workers[0].statusError = { code: 'worker_unreachable', message: 'no answer' };
    };
    const out = await t.run();
    equal(out.status, 'failed');
    match(out.reason, /^precondition not reached: phase \d .*no read of gh nibfin status could be judged.*worker_unreachable: no answer/);
    t.clean();
  }
});

test('offline-requeue-setting: a failing status quotes no output of other repositories', async () => {
  const t = harness();
  t.hooks.status = (args) =>
    args.length === 1 && args[0] === 'status' ? { code: 1, stdout: `${OTHER} Document offlineRequeueMinutes`, stderr: `boom in ${OTHER}` } : undefined;
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: .*gh nibfin status exited 1: boom in <owner>\/another-repository/);
});

test('offline-requeue-setting: without a finished job it is a precondition not reached', async () => {
  const t = harness();
  t.hooks.jobs = false;
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: phase 1 .*waiting for a finished Nibfin job of o\/exec#\d+; it had none/);
  match(out.reason, /phase 2 \(90\) and phase 3 \("30"\) did not run/);
  t.clean();
});

test('offline-requeue-setting: after an abort it still closes its Issue and restores main, and names what it could not do', async () => {
  const t = harness();
  t.hooks.shows = () => {
    t.h.abort();
    return { json: false, text: false };
  };
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: .*harness budget of 190 min ran out/);
  match(out.reason, /cleanup failed: waiting for idle Runner slots: /);
  t.clean();
});

test('offline-requeue-setting: a cleanup failure fails a passing run', async () => {
  const t = harness();
  let phases = 0;
  t.hooks.shows = () => {
    // After the last phase's read, nibfin-host reports a slot that never frees.
    if (mainFiles(t.h, EXEC)?.get('.nibfin/settings.json')?.content.includes('"30"') && ++phases) t.h.nibfin.busy = { scripted: 1 };
    return { json: t.invalid(), text: t.invalid() };
  };
  const out = await t.run();
  equal(out.status, 'failed');
  match(out.reason, /^cleanup failed: waiting for idle Runner slots: /);
  t.clean();
});
