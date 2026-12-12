import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { seedDrift } from '../../scenarios/management/init-settings.ts';
import { GitHubError, createGitHub } from '../../src/host/github.ts';
import { routes, type Handler } from './fake.ts';

const R = '/repos/o/exec';
const now = () => 5000;

/**
 * A fake execution repository for the drift step's seeding writes, behind a client built with
 * retry as the scenarios' client is: no ruleset covers main, and the given routes override the
 * defaults. Returns the client and the calls made, without the GETs the step reads with.
 */
function seedRepo(overrides: Record<string, Handler | object>) {
  const lines: string[] = [];
  const { fetchFn, calls } = routes({
    [`PATCH ${R}`]: {},
    [`DELETE ${R}/labels/request`]: { status: 204 },
    [`GET ${R}/rules/branches/main`]: [],
    [`POST ${R}/rulesets`]: { id: 7 },
    [`PUT ${R}/branches/main/protection`]: {},
    ...overrides,
  });
  const gh = createGitHub(() => 'tok', fetchFn, undefined, undefined, {
    log: (l: string) => lines.push(l),
    sleep: async () => {},
  });
  const writes = () => calls.filter((c) => !c.startsWith('GET ')).map((c) => c.split('?')[0] ?? c);
  return { gh, writes, lines };
}

/** A handler answering with each status in turn, then 200 with `data` from then on. */
function failing(statuses: number[], data: unknown = {}): Handler {
  return () => {
    const status = statuses.shift();
    return status === undefined ? { data } : { status, data: { message: 'Server Error' } };
  };
}

test('a branch-protection PUT answered once with 500 is sent again and the drift seeding goes on', async () => {
  const { gh, writes, lines } = seedRepo({ [`PUT ${R}/branches/main/protection`]: failing([500]) });
  equal((await seedDrift(gh, 'o/exec', now)).seededId, 7);
  deepEqual(writes(), [
    `PATCH ${R}`,
    `DELETE ${R}/labels/request`,
    `POST ${R}/rulesets`,
    `PUT ${R}/branches/main/protection`,
    `PUT ${R}/branches/main/protection`,
  ]);
  equal(lines.length, 1);
  ok(lines[0]?.startsWith(`GitHub PUT ${R}/branches/main/protection returned 500; trying again`));
});

test('the settings PATCH and the label DELETE answered with a transient 5xx are sent again', async () => {
  const { gh, writes } = seedRepo({
    [`PATCH ${R}`]: failing([502]),
    [`DELETE ${R}/labels/request`]: failing([503], undefined),
  });
  equal((await seedDrift(gh, 'o/exec', now)).seededId, 7);
  deepEqual(writes().slice(0, 4), [`PATCH ${R}`, `PATCH ${R}`, `DELETE ${R}/labels/request`, `DELETE ${R}/labels/request`]);
});

test('the answer to the settings write is returned with its status and time, also after a resent PATCH', async () => {
  const answered = { delete_branch_on_merge: true, pull_request_creation_policy: 'all' };
  const { gh, writes } = seedRepo({ [`PATCH ${R}`]: failing([502], answered) });
  deepEqual(await seedDrift(gh, 'o/exec', now), { seededId: 7, write: { status: 200, settings: answered, at: 5000 } });
  equal(writes().filter((c) => c === `PATCH ${R}`).length, 2);
});

test('a settings write answered without a body names no values', async () => {
  const { gh } = seedRepo({ [`PATCH ${R}`]: { status: 204 } });
  deepEqual((await seedDrift(gh, 'o/exec', now)).write, { status: 204, settings: {}, at: 5000 });
});

test('a covering ruleset delete answered with 500 and then 404 counts as deleted', async () => {
  let covered = true;
  const statuses = [500, 404];
  const { gh, writes } = seedRepo({
    [`GET ${R}/rules/branches/main`]: () => (covered ? [{ type: 'pull_request', ruleset_id: 3 }] : []),
    [`DELETE ${R}/rulesets/3`]: () => {
      covered = false;
      return { status: statuses.shift() ?? 404, data: { message: 'x' } };
    },
  });
  equal((await seedDrift(gh, 'o/exec', now)).seededId, 7);
  deepEqual(writes().filter((c) => c.startsWith('DELETE ')), [
    `DELETE ${R}/labels/request`,
    `DELETE ${R}/rulesets/3`,
    `DELETE ${R}/rulesets/3`,
  ]);
});

test('a seeded ruleset POST answered with 500 is not sent again and fails naming the call', async () => {
  const { gh, writes, lines } = seedRepo({ [`POST ${R}/rulesets`]: failing([500]) });
  await rejects(seedDrift(gh, 'o/exec', now), (e: unknown) => {
    ok(e instanceof GitHubError);
    equal(e.message.startsWith(`GitHub POST ${R}/rulesets returned 500`), true);
    equal(e.message.includes('tries'), false);
    return true;
  });
  deepEqual(writes(), [`PATCH ${R}`, `DELETE ${R}/labels/request`, `POST ${R}/rulesets`]);
  deepEqual(lines, []);
});

test('a branch-protection PUT that keeps answering 500 fails naming the call and the tries', async () => {
  const { gh, writes } = seedRepo({ [`PUT ${R}/branches/main/protection`]: failing([500, 500, 500]) });
  await rejects(seedDrift(gh, 'o/exec', now), (e: unknown) => {
    ok(e instanceof GitHubError);
    ok(e.message.startsWith(`GitHub PUT ${R}/branches/main/protection returned 500`));
    ok(e.message.endsWith(' (after 3 tries)'));
    return true;
  });
  equal(writes().filter((c) => c.startsWith('PUT ')).length, 3);
});
