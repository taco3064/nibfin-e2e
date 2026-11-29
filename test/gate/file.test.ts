import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import { fence, fileSubject, filingContext } from '../../src/gate/file.ts';
import { FakeGate } from './fake.ts';

const E2E = 'taco3064/nibfin-e2e';
const SINCE = '2026-11-27T09:00:00Z';
const subject = { title: 'Scenario failed: a', body: 'body text', comment: 'comment text' };

test('fence is longer than any backtick run inside', () => {
  equal(fence('plain'), '```text\nplain\n```');
  equal(fence('a ```` b'), '`````text\na ```` b\n`````');
});

test('creates the request with label and Owner assignee in one call and reads it back', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['other'] });
  const ctx = await filingContext(gh, '42', SINCE);
  const f = await fileSubject(ctx, subject);
  equal(f.decision, 'created');
  equal(f.number, 3);
  deepEqual(gh.writes, ['POST /repos/taco3064/nibfin-e2e/issues']);
  const issue = gh.repo(E2E)[2];
  deepEqual([issue?.labels, issue?.assignees], [['request'], ['taco3064']]);
  equal(issue?.body, '<!-- nibfin-e2e:run 42 -->\nbody text');
});

test('reuses the lowest-numbered open request with the same title by one comment per run', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  const first = await fileSubject(await filingContext(gh, '42', SINCE), subject);
  equal(first.decision, 'commented');
  equal(first.number, 1);
  equal(gh.repo(E2E)[0]?.comments[0]?.body, '<!-- nibfin-e2e:run 42 -->\ncomment text');
  // A re-run attempt of the same run finds its comment since the run start.
  const again = await fileSubject(await filingContext(gh, '42', SINCE), subject);
  equal(again.decision, 'already commented');
  equal(gh.repo(E2E)[0]?.comments.length, 1);
  match(gh.reads.find((r) => r.includes('/comments')) ?? '', /since=2026-11-27T09%3A00%3A00Z/);
  // A later run comments again.
  equal((await fileSubject(await filingContext(gh, '43', SINCE), subject)).decision, 'commented');
  equal(gh.repo(E2E)[0]?.comments.length, 2);
});

test('a redo after a crash before read-back recognizes its own request', async () => {
  const gh = new FakeGate();
  gh.crash = { at: 'GET /repos/taco3064/nibfin-e2e/issues/1' };
  const crashed = await fileSubject(await filingContext(gh, '42', SINCE), subject);
  equal(crashed.decision, 'failed');
  match(crashed.reason, /simulated crash/);
  const redo = await fileSubject(await filingContext(gh, '42', SINCE), subject);
  equal(redo.decision, 'already filed');
  equal(gh.repo(E2E).length, 1);
  equal(gh.repo(E2E)[0]?.comments.length, 0);
});

test('a request closed while this run commented is replaced by a new one', async () => {
  const gh = new FakeGate();
  const open = gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/issues/1/comments')) open.state = 'closed';
  };
  const f = await fileSubject(await filingContext(gh, '42', SINCE), subject);
  equal(f.decision, 'created');
  equal(f.number, 2);
  match(f.reason, /#1 was closed/);
});

test('a read-back mismatch is a failed decision, never a silent success', async () => {
  for (const drop of [{ labels: true }, { assignees: true }]) {
    const gh = new FakeGate();
    gh.dropOnCreate = drop;
    const f = await fileSubject(await filingContext(gh, '42', SINCE), subject);
    equal(f.decision, 'failed');
    match(f.reason, drop.labels ? /label request is missing/ : /taco3064 is not assigned/);
  }
});

const GH_NIBFIN = 'taco3064/gh-nibfin';
const origin = (repo: string, n: number) => `Origin: https://github.com/${repo}/issues/${n}`;
const legSubject = (title = 'Scenario failed: a', platforms = ['linux']) => ({
  title,
  body: 'unused',
  legs: { platforms, render: (p: readonly string[]) => `occurrences on ${p.join(', ')}` },
});
const timelineReads = (gh: FakeGate) => gh.reads.filter((r) => r.includes('/timeline'));

/** A closed earlier request for `Scenario failed: a` (#1) and an open `scope` Issue (#2) with it as Origin. */
function scopeCovering(): FakeGate {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: `Some text\n${origin(E2E, 1)}\n` });
  return gh;
}

test('comments on an open scope Issue whose Origin is an earlier closed request instead of filing (R8.20)', async () => {
  const gh = scopeCovering();
  const f = await fileSubject(await filingContext(gh, '42', SINCE, ['Scenario failed: a']), legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 2);
  equal(f.url, 'https://github.com/taco3064/nibfin-e2e/issues/2');
  match(f.reason, /commented on taco3064\/nibfin-e2e#2 \(scope\)/);
  match(f.reason, /taco3064\/nibfin-e2e#1 → taco3064\/nibfin-e2e#2/);
  match(f.reason, /earlier request #1/);
  deepEqual(gh.writes, ['POST /repos/taco3064/nibfin-e2e/issues/2/comments']);
  const body = gh.repo(E2E)[1]?.comments[0]?.body ?? '';
  match(body, /^<!-- nibfin-e2e:run 42 -->\n/);
  match(body, /Proposal R8\.20/);
  match(body, /occurrences on linux/);
  match(body, /<!-- nibfin-e2e:run 42 leg linux -->$/);
  equal(gh.repo(E2E).length, 2);
});

test('follows a two-step Origin chain through a closed duplicate request', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Same as #1', state: 'closed', labels: ['request'], body: origin(E2E, 1) });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: origin(E2E, 2) });
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 3);
  match(f.reason, /#1 → taco3064\/nibfin-e2e#2 → taco3064\/nibfin-e2e#3/);
  equal(gh.repo(E2E).length, 3);
});

test('a covering Issue in another repository of the Owner counts, and nibfin-e2e comes first', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(GH_NIBFIN, { title: 'Fix a there', labels: ['request'], body: origin(E2E, 1) });
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'commented');
  equal(f.url, 'https://github.com/taco3064/gh-nibfin/issues/1');
  match(f.reason, /taco3064\/gh-nibfin#1 \(request\)/);
  deepEqual(gh.writes, ['POST /repos/taco3064/gh-nibfin/issues/1/comments']);
  // With an nibfin-e2e covering Issue as well, that one receives the next run's comment.
  gh.addIssue(E2E, { title: 'Fix a here', labels: ['scope'], body: origin(E2E, 1) });
  const next = await fileSubject(await filingContext(gh, '43', SINCE), legSubject());
  equal(next.url, 'https://github.com/taco3064/nibfin-e2e/issues/2');
});

test('a re-run attempt of the same run does not comment twice, also after a crash before read-back', async () => {
  const gh = scopeCovering();
  equal((await fileSubject(await filingContext(gh, '42', SINCE), legSubject())).decision, 'commented');
  const again = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(again.decision, 'already commented');
  equal(again.number, 2);
  match(again.reason, /this run commented linux on taco3064\/nibfin-e2e#2/);
  equal(gh.repo(E2E)[1]?.comments.length, 1);

  const crashed = scopeCovering();
  crashed.crash = { at: 'GET /repos/taco3064/nibfin-e2e/issues/2' };
  equal((await fileSubject(await filingContext(crashed, '42', SINCE), legSubject())).decision, 'failed');
  const redo = await fileSubject(await filingContext(crashed, '42', SINCE), legSubject());
  equal(redo.decision, 'already commented');
  equal(crashed.repo(E2E)[1]?.comments.length, 1);
  equal(crashed.repo(E2E).length, 2);

  // A new leg of the same run is commented on its own.
  const more = await fileSubject(await filingContext(gh, '42', SINCE), legSubject(undefined, ['linux', 'macos']));
  equal(more.decision, 'commented');
  match(gh.repo(E2E)[1]?.comments[1]?.body ?? '', /leg macos -->$/);
  equal(gh.repo(E2E)[1]?.comments[1]?.body.includes('leg linux'), false);
});

test('files a new request when the failure recurs after the covering Issue is closed', async () => {
  const gh = scopeCovering();
  equal((await fileSubject(await filingContext(gh, '42', SINCE), legSubject())).decision, 'commented');
  (gh.repo(E2E)[1] as { state: string }).state = 'closed';
  const f = await fileSubject(await filingContext(gh, '43', SINCE), legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  equal(gh.repo(E2E)[1]?.comments.length, 1);
});

test('a covering Issue closed while this run comments leads to a new request', async () => {
  const gh = scopeCovering();
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/issues/2/comments')) (gh.repo(E2E)[1] as { state: string }).state = 'closed';
  };
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  match(f.reason, /covering taco3064\/nibfin-e2e#2 was closed while this run commented/);
});

test('unrelated Origin chains, prose mentions and private or foreign repositories do not count', async () => {
  const cases: [string, (gh: FakeGate) => void][] = [
    ['another title', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: b', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix b', labels: ['scope'], body: origin(E2E, 1) });
    }],
    ['a prose mention', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix', labels: ['scope'], body: `See https://github.com/${E2E}/issues/1\n${origin(E2E, 9)}` });
    }],
    ['a private repository', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue('taco3064/hidden', { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
      gh.privateRepos.add('taco3064/hidden');
    }],
    ['another owner', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue('someone/else', { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
    }],
    ['an unlabelled Issue', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix', labels: [], body: origin(E2E, 1) });
    }],
  ];
  for (const [name, setup] of cases) {
    const gh = new FakeGate();
    setup(gh);
    const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
    equal(f.decision, 'created', name);
    equal(gh.writes.filter((w) => w.endsWith('/comments')).length, 0, name);
  }
});

test('an unreadable chain Issue is named with its call and cause while the subject is still filed', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: origin(E2E, 1) });
  gh.deny.set('GET /repos/taco3064/nibfin-e2e/issues/1/timeline', 403);
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  match(f.reason, /could not be read \(taco3064\/nibfin-e2e#1: GitHub GET \/repos\/taco3064\/nibfin-e2e\/issues\/1\/timeline returned 403/);

  // The earlier requests' list is the same call as the open requests' one, so it is denied only
  // after the filing context was read.
  const list = new FakeGate();
  const ctx = await filingContext(list, '42', SINCE);
  list.deny.set('GET /repos/taco3064/nibfin-e2e/issues', 500);
  const g = await fileSubject(ctx, legSubject());
  equal(g.decision, 'created');
  match(g.reason, /could not be read \(earlier requests: GitHub GET \/repos\/taco3064\/nibfin-e2e\/issues returned 500/);
});

test('a failed comment write on the covering Issue is named and the subject is filed', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(GH_NIBFIN, { title: 'Fix a there', labels: ['scope'], body: origin(E2E, 1) });
  gh.deny.set('POST /repos/taco3064/gh-nibfin/issues/1/comments', 403);
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'created');
  equal(f.number, 2);
  match(f.reason, /commenting on covering taco3064\/gh-nibfin#1 \(scope\) failed \(GitHub POST .* returned 403/);
});

test('an open same-title request is still commented on, and other subjects read no timelines', async () => {
  const gh = scopeCovering();
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  const f = await fileSubject(await filingContext(gh, '42', SINCE), legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 3);
  deepEqual(timelineReads(gh), []);

  const other = new FakeGate();
  other.addIssue(E2E, { title: 'Job failed: a', state: 'closed', labels: ['request'] });
  other.addIssue(E2E, { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
  const g = await fileSubject(await filingContext(other, '42', SINCE), legSubject('Job failed: a'));
  equal(g.decision, 'created');
  deepEqual(timelineReads(other), []);
  deepEqual(other.reads.filter((r) => r.includes('state=all&labels')), []);
});
