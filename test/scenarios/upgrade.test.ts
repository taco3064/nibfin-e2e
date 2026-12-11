// The upgrade and image-switch scenarios over a simulated product that follows or breaks the rules
// (Proposal R5.38, R5.40, R5.55, R5.89, R5.92, R5.93, R6.22), and the starting state the harness makes for them.
import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { Check } from '../../scenarios/lib/check.ts';
import { placeCommit } from '../../scenarios/lib/image.ts';
import { missedSwitchReason, unitFile, withUnitImage } from '../../scenarios/lib/host-image.ts';
import { imageSwitch } from '../../scenarios/management/image-switch.ts';
import { judgeNoSignIn, judgeRedeployDecision, judgeUpgradeEnd, upgrade } from '../../scenarios/management/upgrade.ts';
import type { WorkerState } from '../../scenarios/management/upgrade.ts';
import { CLOUDFLARE_ENV_BLANK } from '../../scenarios/lib/worker-gist.ts';
import { readLiveBuild } from '../../scenarios/lib/worker-live.ts';
import { EXEC } from './kit.ts';
import { WORKER } from './nibfin-host.ts';
import { CF_ACCOUNT, CF_TOKEN, LINK, NEW_REF, NEW_SHA, OLD_REF, OLD_SHA, ORG_WORKER, upgradeSim } from './upgrade-sim.ts';
import type { Deviations } from './upgrade-sim.ts';

async function run(which: typeof upgrade | typeof imageSwitch, d: Deviations = {}) {
  const sim = upgradeSim(d);
  const before = { settings: sim.nibfin.settings(), unit: readFileSync(unitFile(sim.kit.env, 1), 'utf8') };
  const out = await which(() => sim.kit, sim.services).run(sim.ctx);
  ok(![CF_TOKEN, CF_ACCOUNT].some((v) => out.reason.includes(v)), 'no reason has the token or the account id');
  /** Whatever happened, nibfin-host is back as it was. */
  const restored = () => {
    deepEqual(sim.nibfin.settings(), before.settings);
    equal(readFileSync(unitFile(sim.kit.env, 1), 'utf8'), before.unit);
    equal(sim.nibfin.container?.image, NEW_REF);
    deepEqual(readdirSync(dirname(sim.nibfin.file)), ['settings.json'], 'no temporary file is left');
    ok(sim.repo(EXEC).issues.every((i) => i.state === 'closed'), 'every hold is closed');
  };
  return { ...sim, out, restored };
}

/** Fails with exactly these problems, in this order, and leaves the host restored. */
async function fails(which: typeof upgrade | typeof imageSwitch, d: Deviations, ...why: RegExp[]) {
  const r = await run(which, d);
  equal(r.out.status, 'failed', r.out.reason);
  for (const w of why) match(r.out.reason, w);
  r.restored();
  return r;
}

test('upgrade: a product that follows the rules passes and leaves nibfin-host as it was', async () => {
  const r = await run(upgrade);
  equal(r.out.status, 'passed', r.out.reason);
  match(
    r.out.reason,
    new RegExp(
      `the Worker was behind and was redeployed: it went from the build c{40} to ${NEW_SHA} with the API token and no device login, and its deployment from d1 \\(\\S+\\) to d2 \\(\\S+\\); ` +
        `no repository changed, and a second upgrade without a Cloudflare credential changed nothing, kept the Worker's commit and deployment, did not sign in to Cloudflare and used the Worker ${WORKER}, which the owner's gist names$`,
    ),
  );
  r.restored();
  equal(statSync(r.nibfin.file).mode & 0o777, 0o600);
  // The first command gets the API token as its only Cloudflare value and does not wait for the limit again.
  // The second gets no Cloudflare value and keeps its own wait.
  const blank = Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, '']));
  deepEqual(r.upgrades, [{ limitWaited: true, env: { ...blank, CLOUDFLARE_API_TOKEN: CF_TOKEN } }, { env: blank }]);
  // The Worker is asked without a credential, and Cloudflare is only read.
  deepEqual([...r.sent].sort(), [`api.cloudflare.com Bearer ${CF_TOKEN}`, 'nibfin-1.test.workers.dev null']);
  ok(r.web.calls.every((c) => c.startsWith('GET ')));
});

test('upgrade: a Worker that was already current passes and says that the redeploy was not exercised', async () => {
  const r = await run(upgrade, { workerCurrent: true });
  equal(r.out.status, 'passed', r.out.reason);
  match(r.out.reason, /the Worker already reported a{40} and kept its deployment d1 \(\S+\), so the redeploy of a Worker that is behind, with the API token \(R5\.92, R5\.93\), was not exercised in this run/);
  doesNotMatch(r.out.reason, /no device login/);
  // An organization's Worker in the same gist can be behind, and its redeploy needs the sign-in too.
  const org = await run(upgrade, { workerCurrent: true, redeploysOrg: true });
  equal(org.out.status, 'passed', org.out.reason);
});

const LIVE = `${WORKER}/live`;
/** The values every failure of the redeploy decision names, as a pattern. */
const facts = (buildBefore: string, buildAfter: string, before: string, after: string) =>
  `GET ${LIVE} reported the build ${buildBefore} before it and ${buildAfter} after it, the latest commit is ${NEW_SHA}, of ${NEW_REF}, ` +
  `and the Worker's latest deployment on Cloudflare was ${before} \\(\\S+\\) before it and is ${after} \\(\\S+\\) after it`;

/** The problems of a failed reason that name this rule. */
const problemsOf = (reason: string, rule: string) => reason.split(/; (?=R\d+\.\d+: )/).filter((p) => p.startsWith(`${rule}: `));

test('upgrade: a device login fails R5.92 with its line, the command and the output', async () => {
  const line = '"failed: sign in to Cloudflare \\(cloudflare_login_failed: .*timed out after 300 seconds\\)"; output read: [^]*enter code WXYZ1234';
  for (const workerCurrent of [false, true]) {
    const first = await fails(upgrade, { deviceLogin: 1, workerCurrent }, new RegExp(`R5\\.92: gh nibfin upgrade --yes should use the API token .* sign-in line ${line}`));
    equal(problemsOf(first.out.reason, 'R5.92').length, 1);
    equal(first.upgrades.length, 1, 'no second run after one that did not apply');
  }
  const second = await fails(upgrade, { deviceLogin: 2 }, new RegExp(`R5\\.92: a second gh nibfin upgrade --yes, .* must not sign in to Cloudflare, but its output has the line ${line}`));
  equal(problemsOf(second.out.reason, 'R5.92').length, 1);
  deepEqual(problemsOf(second.out.reason, 'R5.89'), [], 'the failed command lists no Worker, which is not a second cause');
});

test('upgrade: a sign-in with nothing to redeploy fails R5.92 in either run', async () => {
  await fails(upgrade, { workerCurrent: true, idleSignIn: 1 }, /^R5\.92: gh nibfin upgrade --yes must sign in to Cloudflare only to redeploy a Worker, but its output has "\[confirmed\] sign in to Cloudflare: [^"]*" and no "redeploy Nibfin Worker" item; output read: /);
  await fails(upgrade, { idleSignIn: 2 }, /^R5\.92: a second .* must not sign in to Cloudflare, but its output has the line "\[confirmed\] sign in to Cloudflare: /);
  // Without a read-back the progress line shows it.
  const c = new Check();
  judgeNoSignIn(c, 'CMD', { code: 1, stdout: '', stderr: 'started: sign in to Cloudflare\r\nnot_applied: upgrade did not sign in to Cloudflare' });
  match(c.problems.join(), /^R5\.92: CMD must not .* the line "started: sign in to Cloudflare"; output read: /);
  const none = new Check();
  judgeNoSignIn(none, 'CMD', { code: 1, stdout: '', stderr: 'x: upgrade did not sign in to Cloudflare' });
  deepEqual(none.problems, []);
});

test('upgrade: a Worker that became current without a new deployment fails R5.93, without a confirmed redeploy R5.92', async () => {
  await fails(upgrade, { sameDeployment: true }, new RegExp(`^R5\\.93: gh nibfin upgrade --yes must redeploy a Worker that is behind the latest image, but made no new deployment: ${facts('c{40}', 'a{40}', 'd1', 'd1')}$`));
  await fails(upgrade, { noRedeployItem: true }, new RegExp(`^R5\\.92: .* did not finish the step "redeploy Nibfin Worker ${WORKER}" .*: the read-back lists .* not at all; lines read: [^;]*; nothing stored$`));
});

test('upgrade: a first run that deploys a Worker that is already current fails R5.93, also when the command failed', async () => {
  const wrong = `R5\\.93: gh nibfin upgrade --yes must not deploy a Worker that is already current, but its latest deployment changed: ${facts('a{40}', 'a{40}', 'd1', 'd2')}; a deploy made outside this run would look the same`;
  await fails(upgrade, { workerCurrent: true, firstDeploys: true }, new RegExp(`^${wrong}$`));
  await fails(upgrade, { workerCurrent: true, firstDeploys: true, openItems: ['restart nibfin-host-1-e2e.service: inactive'] }, new RegExp(`^R5\\.38: [^]*inactive[^]*; ${wrong}$`));
});

test('upgrade: a Worker that was not redeployed fails R5.93 only when the command reported success', async () => {
  const failed = await fails(upgrade, { workerStaysBehind: true, openItems: ['restart nibfin-host-1-e2e.service: inactive'] }, /R5\.38: gh nibfin upgrade --yes exited 1/);
  deepEqual(problemsOf(failed.out.reason, 'R5.93'), []);
  const oldImage = await fails(upgrade, { workerStaysBehind: true, keepsOldImage: true }, /R5\.38: after gh nibfin upgrade --yes nibfin-host runs/);
  equal(problemsOf(oldImage.out.reason, 'R5.93').length, 1);
});

test('upgrade: a starting commit that cannot be matched passes and says that the decision was not reachable', async () => {
  for (const [startBuild, why] of [[null, 'it names no commit'], ['abc1234', '"abc1234" is not a full commit SHA']] as const) {
    const r = await run(upgrade, { startBuild });
    equal(r.out.status, 'passed', r.out.reason);
    ok(r.out.reason.includes(`could not be matched (${why}), so the decision on a Worker that is behind (R5.93) was not reachable in this run; the Worker went from the build ${startBuild} to ${NEW_SHA}`), r.out.reason);
    doesNotMatch(r.out.reason, /was behind and was redeployed/);
  }
});

test('upgrade: a Worker that names no commit after the redeploy fails R5.93', async () => {
  const r = await fails(upgrade, { losesBuild: true }, new RegExp(`^R5\\.93: after gh nibfin upgrade --yes the Worker must report the commit it was built from, but GET ${LIVE} names none \\(build null\\), expected a{40}, the commit of ${NEW_REF}$`));
  equal(r.upgrades.length, 1);
});

test('upgrade: another commit on /live after the second run fails R5.93, an edge that is late for a moment does not', async () => {
  await fails(upgrade, { secondBuild: { build: OLD_SHA } }, new RegExp(`^R5\\.93: a second .* credential, must not deploy .*, but it no longer reports the latest commit: ${facts('a{40}', 'c{40}', 'd2', 'd2')}; a deploy`));
  const late = await run(upgrade, { secondBuild: { build: OLD_SHA, reads: 2 } });
  equal(late.out.status, 'passed', late.out.reason);
});

test('placeCommit: only a main commit after the latest one is behind; anything else is not guessed', () => {
  const [newer, older] = ['e'.repeat(40), 'd'.repeat(40)];
  const commits = [newer, NEW_SHA, older, OLD_SHA];
  deepEqual(placeCommit(NEW_SHA, NEW_SHA, commits), { at: 'current' });
  for (const sha of [older, OLD_SHA]) deepEqual(placeCommit(sha, NEW_SHA, commits), { at: 'behind' });
  const reasons: [string | null, RegExp][] = [
    [null, /^it names no commit$/],
    [OLD_SHA.slice(0, 7), /^"c{7}" is not a full commit SHA$/],
    ['f'.repeat(40), /^f{40} is not among the latest 4 nibfin-core main commits$/],
    [newer, /^e{40} is newer than a{40}, the commit of the latest image$/],
  ];
  for (const [sha, why] of reasons) {
    const p = placeCommit(sha, NEW_SHA, commits);
    match(p.at === 'unmatched' ? p.reason : p.at, why);
  }
});

test('judgeRedeployDecision: the deployment must follow the commit on /live', async () => {
  const answer = (build?: string | null) => JSON.stringify({ ok: true, build, hosts: { online: 1, total: 1 } });
  /** The Worker as a recorded `/live` answer and a recorded deployment read show it. */
  const state = async (body: string, id: string): Promise<WorkerState> => ({
    build: await readLiveBuild(async () => new Response(body), { workerUrl: WORKER, ownerId: 1 }),
    account: { deployment: { id, createdOn: '2026-12-01T00:00:00Z' } },
  });
  const judge = async (before: [string, string], after: [string, string], buildReported = false) => {
    const c = new Check();
    const [b, a] = [await state(...before), await state(...after)];
    const start = placeCommit(b.build, NEW_SHA, [NEW_SHA, OLD_SHA]);
    judgeRedeployDecision(c, { command: 'CMD', liveUrl: LIVE, ref: NEW_REF, newSha: NEW_SHA, start, before: b, after: a, buildReported });
    ok(c.problems.length <= 1, 'one cause is one problem');
    return c.problems.join();
  };
  const [current, behind, none, short] = [answer(NEW_SHA), answer(OLD_SHA), answer(), answer('abc1234')];

  equal(await judge([current, 'd1'], [current, 'd1']), '', 'current, no redeploy');
  equal(await judge([behind, 'd1'], [current, 'd2']), '', 'behind, redeployed');
  equal(await judge([behind, 'd1'], [behind, 'd2']), '', 'a redeploy that /live does not show is the wait\'s own failure');
  for (const [after, build] of [[behind, 'c{40}'], [current, 'a{40}'], [none, 'null']] as const)
    match(await judge([behind, 'd1'], [after, 'd1']), new RegExp(`^R5\\.93: CMD must redeploy .*: ${facts('c{40}', build, 'd1', 'd1')}$`));
  match(await judge([current, 'd1'], [current, 'd2']), new RegExp(`^R5\\.93: CMD must not deploy .*, but its latest deployment changed: ${facts('a{40}', 'a{40}', 'd1', 'd2')}; `));
  match(await judge([current, 'd1'], [none, 'd1']), /but it no longer reports the latest commit: .* and null after it/);
  match(await judge([current, 'd1'], [behind, 'd2']), /but its latest deployment changed and it no longer reports the latest commit: /);
  equal(await judge([current, 'd1'], [none, 'd1'], true), '', 'a build that is already reported');
  match(await judge([current, 'd1'], [none, 'd2'], true), /but its latest deployment changed: /);
  for (const start of [none, answer(null), short]) {
    equal(await judge([start, 'd1'], [current, 'd2']), '');
    equal(await judge([start, 'd1'], [start, 'd1']), '', 'nothing is concluded from a commit that cannot be placed');
    match(await judge([start, 'd1'], [current, 'd1']), /^R5\.93: CMD left the Worker current without a new deployment: /);
  }
});

test('upgrade: a second run on another Worker than the gist names, or without the gist, fails R5.89', async () => {
  const other = 'https://nibfin-1.other.workers.dev';
  const differs = new RegExp(`^R5\\.89: a second gh nibfin upgrade --yes, .*: the test owner's Worker in the workers line of the output is ${other}, but workerUrl in the owner's gist is ${WORKER}$`);
  await fails(upgrade, { secondWorkers: [other] }, differs);
  await fails(upgrade, { secondWorkers: [WORKER, other] }, differs);
  await fails(upgrade, { gistWorker: other }, new RegExp(`^R5\\.89: .* is ${WORKER}, but workerUrl in the owner's gist is ${other}$`));
  const none = new RegExp(`^R5\\.89: .* names no Worker, but workerUrl in the owner's gist is ${WORKER}$`);
  for (const secondWorkers of [[], [ORG_WORKER], null]) {
    await fails(upgrade, { secondWorkers }, none);
    // A `not_applied` that is accepted because only App permissions are missing does not excuse the comparison.
    await fails(upgrade, { secondWorkers, openItems: [`add in the App settings ${LINK}: missing: checks`] }, none);
  }
  await fails(upgrade, { gistWorker: null }, /^R5\.89: the Worker of a second .* cannot be compared with the owner's gist: worker gist: GET \/gists listed 0 gist/);

  // nibfin-host's settings name the same Worker, so only the notes show that the gist was not used.
  const unread = "The gh login cannot read your gists, where gh nibfin setup records its Workers, so only this host's Worker is checked";
  await fails(upgrade, { secondNote: unread }, /^R5\.89: a second .* did not use the Worker record in the owner's gist; it printed "- The gh login cannot read your gists, [^"]*"$/);
  const skipped = (id: number) => `the Nibfin Worker record nibfin-worker-${id}.json in https://gist.github.com/${'0a'.repeat(10)} is not usable (version 2); that Worker is skipped: run gh nibfin setup`;
  const bad = await fails(upgrade, { secondNote: skipped(1) }, /^R5\.89: .* it printed "- the Nibfin Worker record nibfin-worker-1\.json in https:\/\/gist\.github\.com\/0a0a0a0a… is not usable/);
  ok(!bad.out.reason.includes('0a'.repeat(10)), 'the whole gist id is the link to a secret gist');
  const org = await run(upgrade, { secondNote: skipped(7) });
  equal(org.out.status, 'passed', org.out.reason);
});

test('upgrade: a Worker that stays behind fails R5.38 for its build and R5.93 for the decision, and gets no second run', async () => {
  const r = await fails(upgrade, { workerStaysBehind: true }, new RegExp(`^R5\\.38: [^;]*GET ${LIVE} reports the build c{40}, expected a{40}[^;]*; R5\\.93: [^;]* must redeploy [^;]*${facts('c{40}', 'c{40}', 'd1', 'd1')}$`));
  equal(r.upgrades.length, 1);
});

test('upgrade: each broken rule fails with the command and the values compared', async () => {
  await fails(upgrade, { restartsDuringJob: true }, /^R5\.40: nibfin-host must restart only when idle, but its container started at \S+ and the hold job .* ended at \S+$/);
  const slots: Deviations['settings'] = (s) => ({ ...s, providers: { scripted: { slots: 1 } } });
  await fails(upgrade, { settings: slots }, /^R5\.40: gh nibfin upgrade --yes left providers in .* as \{"scripted":\{"slots":1\}\}, expected \{"scripted":\{"slots":2\}\}/);
  const provider: Deviations['settings'] = (s) => ({ ...s, providers: { claude: { slots: 2 } } });
  await fails(upgrade, { settings: provider }, /^R5\.40: .* as \{"claude":\{"slots":2\}\}/);
  await fails(upgrade, { settings: (s) => ({ ...s, limits: { memory: 1 } }) }, /^R5\.40: .* left limits in .* as \{"memory":1\}, expected missing$/);
  await fails(upgrade, { unit: (t) => `${t}# extra\n` }, /^R5\.40: .*quadlet unit different: line 7 is "# extra", expected ""$/);
  await fails(upgrade, { keepsOldImage: true }, new RegExp(`R5\\.38: after gh nibfin upgrade --yes nibfin-host runs ${OLD_REF}, expected ${NEW_REF} \\(settings\\.json names ${NEW_REF}\\)`));
  await fails(upgrade, { losesVariable: true }, /^R5\.38: .* must keep the Worker's settings, but its variables are .*NIBFIN_APP_SLUG/);
  await fails(upgrade, { changesLogin: true }, /^R6\.22: .* settings\.json keys env$/);
});

test('upgrade: an opened pull request fails R5.38 and is removed again', async () => {
  const r = await fails(upgrade, { opensPull: true }, /^R5\.38: .* must change no repository, but o\/exec has pull request #77, nibfin\/upgrade at c9 \(before: no such branch\)$/);
  equal(r.repo(EXEC).pulls.find((p) => p.number === 77)?.state, 'closed');
  ok(!r.repo(EXEC).branches.has('nibfin/upgrade'));
});

test('upgrade: a second run that restarts nibfin-host fails R5.38, one that deploys the Worker R5.93', async () => {
  await fails(upgrade, { secondRestarts: true }, /^R5\.38: a second .* must not restart nibfin-host, whose container started at/);
  await fails(upgrade, { secondDeploys: true }, new RegExp(`^R5\\.93: a second .* credential, must not deploy a Worker that is already current, but its latest deployment changed: ${facts('a{40}', 'a{40}', 'd2', 'd3')}; a deploy made outside`));
});

test('upgrade: a newer image before the second run stops it and keeps what the first run did wrong', async () => {
  const moved = 'precondition not reached: GHCR :main is sha256:e{64}, runner add took sha256:\\w{64}; a newer main image appeared after it';
  const alone = await fails(upgrade, { mainMoves: true }, new RegExp(`^${moved}$`));
  equal(alone.upgrades.length, 1);
  const slots: Deviations['settings'] = (s) => ({ ...s, providers: { scripted: { slots: 1 } } });
  const wrong = await fails(
    upgrade,
    { mainMoves: true, changesLogin: true, settings: slots },
    new RegExp(`${moved}; R5\\.40: gh nibfin upgrade --yes left providers in [^;]*; R6\\.22: gh nibfin upgrade --yes changed [^;]* keys env$`),
    /as \{"scripted":\{"slots":1\}\}, expected \{"scripted":\{"slots":2\}\}/,
  );
  equal(wrong.upgrades.length, 1);
  equal(wrong.out.reason.split('GHCR :main is').length, 2, 'the newer image is named once');
});

const APPROVE = 'approve the new permissions https://github.com/settings/installations: not approved: checks';

test('upgrade: missing App permissions alone are accepted with their link; any other unconfirmed item is not', async () => {
  const only = await run(upgrade, { openItems: [`add in the App settings ${LINK}: missing: checks`, APPROVE] });
  equal(only.out.status, 'passed', only.out.reason);
  match(only.out.reason, /not done by upgrade, with the link printed: add in the App settings https:\/\/github\.com\/settings\/apps\/nibfin-owner\/permissions: .* \| approve/);
  const mixed = await fails(upgrade, { openItems: [APPROVE, 'restart nibfin-host-1-e2e.service: inactive'] }, /^R5\.38: the read-back .* has \[not confirmed\] restart nibfin-host-1-e2e\.service: inactive; R5\.38: gh nibfin upgrade --yes exited 1: /);
  equal(mixed.upgrades.length, 1, 'no second run after one that did not apply');

  const c = new Check();
  judgeUpgradeEnd(c, { code: 1, stdout: '  [not confirmed] approve the new permissions: not approved', stderr: 'not_applied: x' });
  deepEqual(c.problems, ['R5.40: gh nibfin upgrade --yes printed no GitHub link for the permission item: approve the new permissions: not approved']);
  const other = new Check();
  judgeUpgradeEnd(other, { code: 1, stdout: `  [not confirmed] ${APPROVE}`, stderr: 'worker_missing: x' });
  match(other.problems.join(), /^R5\.38: gh nibfin upgrade --yes exited 1: .*worker_missing/);
});

test('a hold that ended before its scripted delay is run state, not an R5.40 or R5.55 verdict', async () => {
  const early = (seconds: number) =>
    new RegExp(`^run state: the hold fixture did not keep its slot busy: .* ended before its scripted delay of ${seconds} s.* ran \\d+ s of its scripted ${seconds} s; pause was added at .*had been running \\d+ s.*settings\\.json names .*the unit has Image=.*the running container uses `);
  const a = await fails(upgrade, { jobSeconds: 1 }, early(300));
  const b = await fails(imageSwitch, { jobSeconds: 1 }, early(600));
  for (const r of [a, b]) doesNotMatch(r.out.reason, /R5\.(40|55): not exercised/);
});

test('a starting state that is not reached is a precondition, not a product failure', async () => {
  for (const which of [upgrade, imageSwitch]) {
    const env = await run(which, { noCloudflare: true });
    deepEqual(env.out, { status: 'failed', reason: 'precondition not reached: missing environment variable E2E_CLOUDFLARE_API_TOKEN' });
    const none = await fails(which, { noEarlier: true }, /^precondition not reached: R5\.\d+: .*no earlier image .* verifies against .*no attestations found/);
    deepEqual(none.calls.filter((c) => c.argv[0] === 'systemctl'), []);
    // Each step of putting the earlier image there can fail; whatever was written is put back.
    for (const failsOnce of ['pull', 'daemon-reload', 'restart'] as const) {
      const r = await fails(which, { failsOnce }, new RegExp(`^precondition not reached: R5\\.\\d+: nibfin-host-1-e2e with a job on the earlier image ${OLD_REF}: .*${failsOnce} refused$`));
      equal(r.upgrades.length, 0);
    }
  }
});

test('a nibfin-host that never connects on the earlier image is a precondition, and the restore does not wait for its link', async () => {
  for (const which of [upgrade, imageSwitch])
    for (const downOnEarlier of ['link', 'service'] as const) {
      const r = await fails(which, { downOnEarlier }, new RegExp(`^precondition not reached: R5\\.\\d+: nibfin-host-1-e2e with a job on the earlier image ${OLD_REF}: .*to connect to the Worker after its restart`));
      doesNotMatch(r.out.reason, /run state/);
      equal(r.upgrades.length, 0);
      // Only the wait for the connection itself, which has 5 minutes.
      ok(r.kit.now() < 6 * 60_000, `it took ${r.kit.now()} ms`);
    }
});

test('the restore waits for a running job, and is done also when that job does not end', async () => {
  for (const downOnEarlier of ['link', 'service'] as const) {
    const r = await fails(upgrade, { downOnEarlier, otherJobSeconds: 400 }, /^precondition not reached: /);
    const ended = r.nibfin.containers[0]?.endedAt;
    ok(ended !== undefined && Date.parse(r.nibfin.container?.startedAt ?? '') >= ended, 'restarted only after the job');
  }
  const r = await fails(upgrade, { downOnEarlier: 'link', otherJobSeconds: 3600 }, /^precondition not reached: /);
  doesNotMatch(r.out.reason, /run state/);
  ok(r.logs.some((l) => /the wait for running jobs before it failed: timed out after 900 s .*; last read: shape of o\/exec#99 /.test(l)));
});

test('a scenario that is cut off still writes the files back and restarts nibfin-host', async () => {
  const r = await run(upgrade, { abortsInUpgrade: true });
  equal(r.out.status, 'failed');
  match(r.out.reason, /^run state: .*; the scenario had also failed: R5\.38: the scenario ran out of time$/);
  r.restored();
});

test('the unit gets the image and one more line; none or several Image= lines are refused', () => {
  equal(withUnitImage('[Container]\nImage=a\nPull=never\n', 'b'), '[Container]\nImage=b\nPull=never\n# nibfin-e2e: a line upgrade has to remove\n');
  throws(() => withUnitImage('[Container]\n', 'b'), /has 0 Image= lines, expected one/);
  throws(() => withUnitImage('Image=a\nImage=a\n', 'b'), /has 2 Image= lines, expected one/);
});

test('image-switch: the running job keeps its image and the next one runs the latest', async () => {
  const r = await run(imageSwitch);
  equal(r.out.status, 'passed', r.out.reason);
  match(r.out.reason, new RegExp(`container 1{64} of job \\S+ kept ${OLD_REF} over [1-9]\\d* read\\(s\\) .*; the next job \\S+ ran ${NEW_REF}$`));
  equal(r.upgrades.length, 1);
  r.restored();
});

test('image-switch: a hot swap, an old next job and a built image each fail R5.55', async () => {
  await fails(imageSwitch, { swaps: 'image' }, new RegExp(`R5\\.55: .* of the running job \\S+ reads as ${NEW_REF}, expected ${OLD_REF} \\(hot swap\\)`));
  await fails(imageSwitch, { swaps: 'container' }, /^R5\.55: the running job \S+ got another container than 1{64}: 9{64}$/);
  await fails(imageSwitch, { nextOld: true }, new RegExp(`^R5\\.55: the next job after the upgrade, .* runs ${OLD_REF}, expected ${NEW_REF}; R5\\.55: the host log .* says "Nibfin image: ${OLD_REF}"`));
  await fails(imageSwitch, { builds: true }, /R5\.55: local .* images without a repo digest \(built, not pulled\): built-image/);
  await fails(imageSwitch, { nextSilent: true }, /^precondition not reached: R5\.55: the next job after the upgrade was not held: the hold job \S+ of \S+ on \S+ ended before its scripted Shape Author was seen under way: /);
  await fails(imageSwitch, { openItems: ['restart nibfin-host-1-e2e.service: inactive'] }, /^precondition not reached: R5\.55: the upgrade did not finish: R5\.38: .*inactive/);
});

test('no reason of the two scenarios names a deleted rule', async () => {
  for (const which of [upgrade, imageSwitch]) doesNotMatch((await run(which, { keepsOldImage: true })).out.reason, /R5\.(1|54)\b/);
});

test('the hold lasts 300 s in upgrade and 600 s in image-switch', async () => {
  equal((await run(upgrade, {})).delays[0], 300);
  equal((await run(imageSwitch, {})).delays[0], 600);
});

test('image-switch: an upgrade slower than 300 s but within the hold leaves R5.55 exercised and passing', async () => {
  const slow = await run(imageSwitch, { settingsAfter: 400 });
  equal(slow.out.status, 'passed', slow.out.reason);
  await fails(upgrade, { settingsAfter: 400 }, /^R5\.40: not exercised: .* had been running \d+ s/);
});

test('a hold shorter than upgrade names the elapsed time and the hold times', async () => {
  await fails(
    imageSwitch,
    { settingsAfter: 700 },
    /^R5\.55: not exercised: .*\(started \d{4}-[^)]*\) ended \(success\) at \d{4}-\S* before settings\.json was seen to name \S+; gh nibfin upgrade --yes, started by the scenario at \d{4}-\S*, had been running \d+ s and was still running .*settings\.json names \S+, the unit has Image=/,
  );
});

test('an upgrade that ended without naming the new image is reported with its elapsed time', async () => {
  await fails(
    imageSwitch,
    { restartsDuringJob: true, settings: (s) => ({ ...s, image: OLD_REF }) },
    /^R5\.55: not exercised: .*had been running \d+ s; it ended \(exited 0\) at [\s\S]* and settings\.json does not name /,
  );
});

test('a missed switch reason names how long upgrade ran, how far it got and the hold times', () => {
  const hold = { repo: EXEC, issue: 5, jobId: 'job-1', container: 'c', host: 'nibfin-host-1-e2e', startedAt: '2026-12-06T02:00:00.000Z', seconds: 300, pausedAt: '2026-12-06T02:00:01.000Z' };
  const job = { status: 'completed' as const, conclusion: 'success', startedAt: hold.startedAt, completedAt: '2026-12-06T02:05:00.000Z' };
  const install = { userId: 1, settings: { image: OLD_REF }, unit: `[Container]\nImage=${OLD_REF}\n`, container: { image: OLD_REF } };
  const running = missedSwitchReason(hold, job, { startedAt: '2026-12-06T02:00:10.000Z' }, install, NEW_REF);
  match(running, /started 2026-12-06T02:00:00\.000Z\) ended \(success\) at 2026-12-06T02:05:00\.000Z before settings\.json was seen to name /);
  match(running, /had been running 290 s and was still running/);
  match(running, new RegExp(`settings\\.json names ${OLD_REF}, the unit has Image=${OLD_REF}, the running container uses ${OLD_REF}`));
  const ended = missedSwitchReason(hold, job, { startedAt: '2026-12-06T02:00:10.000Z', ended: 'exited 1', endedAt: '2026-12-06T02:04:00.000Z', result: { code: 1, stdout: 'boom', stderr: '' } }, undefined, NEW_REF, 'no file');
  match(ended, /had been running 230 s; it ended \(exited 1\) at 2026-12-06T02:04:00\.000Z; its output ended with: boom/);
  match(ended, /nibfin-host could not be read \(no file\)/);
  const late = missedSwitchReason(hold, job, { startedAt: '2026-12-06T02:00:10.000Z', ended: 'exited 0', endedAt: '2026-12-06T02:05:03.000Z' }, install, NEW_REF);
  match(late, /had been running 290 s; it ended \(exited 0\) at 2026-12-06T02:05:03\.000Z/);
  match(missedSwitchReason(hold, { ...job, completedAt: null }, { startedAt: '2026-12-06T02:00:10.000Z' }, install, NEW_REF, undefined, '2026-12-06T02:01:10.000Z'), /had been running 60 s/);
});
