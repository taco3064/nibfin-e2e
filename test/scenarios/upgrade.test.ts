// The upgrade and image-switch scenarios over a simulated product that follows or breaks the rules
// (Proposal R5.38, R5.40, R5.55, R5.93, R6.22), and the starting state the harness makes for them.
import { deepEqual, doesNotMatch, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { Check } from '../../scenarios/lib/check.ts';
import { compareCommits, placeAgainstImage, placeCommit } from '../../scenarios/lib/image.ts';
import { missedSwitchReason, unitFile, withUnitImage } from '../../scenarios/lib/host-image.ts';
import { imageSwitch } from '../../scenarios/management/image-switch.ts';
import { judgeNoDeploy, judgeUpgradeEnd, upgrade } from '../../scenarios/management/upgrade.ts';
import { EXEC } from './kit.ts';
import { LINK, NEW_REF, NEW_SHA, OLD_REF, OLD_SHA, upgradeSim } from './upgrade-sim.ts';
import type { Deviations } from './upgrade-sim.ts';

async function run(which: typeof upgrade | typeof imageSwitch, d: Deviations = {}) {
  const sim = upgradeSim(d);
  const before = { settings: sim.nibfin.settings(), unit: readFileSync(unitFile(sim.kit.env, 1), 'utf8') };
  const out = await which(() => sim.kit).run(sim.ctx);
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
      `no repository changed, a second upgrade changed nothing, and neither run deployed the Worker or mentioned Cloudflare\\. ` +
        `The Worker, which the Owner's release flow deploys, reported the build ${NEW_SHA} before and ${NEW_SHA} after \\(not judged\\)$`,
    ),
  );
  r.restored();
  equal(statSync(r.nibfin.file).mode & 0o777, 0o600);
  // The first command does not wait for the limit again, and the second keeps its own wait. Neither gets variables of its own.
  deepEqual(r.upgrades, [{ limitWaited: true }, {}]);
  // The Worker is only asked for its build, without a credential.
  deepEqual([...r.sent], ['nibfin-1.test.workers.dev null']);
  ok(r.web.calls.every((c) => c.startsWith('GET ')));
});

test('upgrade: the build on /live is recorded and not judged, also when it changes or cannot be read', async () => {
  const moved = await run(upgrade, { laterBuild: OLD_SHA });
  equal(moved.out.status, 'passed', moved.out.reason);
  match(moved.out.reason, /reported the build a{40} before and c{40} after \(not judged\)/);
  const down = await run(upgrade, { liveStatus: 500 });
  equal(down.out.status, 'passed', down.out.reason);
  match(down.out.reason, /reported the build unknown \(GET \S+\/live returned 500: .*\) after \(not judged\)/);
});

test('upgrade: a line about deploying the Worker fails R5.93 in either run, a line about Cloudflare R5.38', async () => {
  const line = 'started: redeploy Nibfin Worker https://nibfin-1.test.workers.dev';
  const first = await fails(upgrade, { printed: { run: 1, line } }, new RegExp(`^R5\\.93: gh nibfin upgrade --yes must not deploy the Worker, but its output has the line "${line}"$`));
  equal(first.upgrades.length, 2, 'the command applied, so the second run is made');
  await fails(upgrade, { printed: { run: 2, line } }, /^R5\.93: a second gh nibfin upgrade --yes, with everything current, must not deploy the Worker/);
  await fails(upgrade, { printed: { run: 1, line: 'open https://dash.cloudflare.com/device' } }, /^R5\.38: .* its output mentions Cloudflare in the line "open https:\/\/dash\.cloudflare\.com\/device"$/);
});

test('judgeNoDeploy: progress and read-back lines about the Worker count, notes do not', () => {
  const judge = (stdout: string, stderr = '') => {
    const c = new Check();
    judgeNoDeploy(c, 'CMD', { code: 0, stdout, stderr });
    return c.problems;
  };
  deepEqual(judge('  [confirmed] pull image x: present\nnotes:\n  - the Worker is deployed by the release flow'), []);
  for (const line of ['[confirmed] redeploy Nibfin Worker x: abc', 'deploying', 'started: sign in to Cloudflare'])
    ok(judge('', line).some((p) => p.startsWith('R5.93: ')), line);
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

test('upgrade: each broken rule fails with the command and the values compared', async () => {
  await fails(upgrade, { restartsDuringJob: true }, /^R5\.40: nibfin-host must restart only when idle, but its container started at \S+ and the hold job .* ended at \S+$/);
  const slots: Deviations['settings'] = (s) => ({ ...s, providers: { scripted: { slots: 1 } } });
  await fails(upgrade, { settings: slots }, /^R5\.40: gh nibfin upgrade --yes left providers in .* as \{"scripted":\{"slots":1\}\}, expected \{"scripted":\{"slots":2\}\}/);
  const provider: Deviations['settings'] = (s) => ({ ...s, providers: { claude: { slots: 2 } } });
  await fails(upgrade, { settings: provider }, /^R5\.40: .* as \{"claude":\{"slots":2\}\}/);
  await fails(upgrade, { settings: (s) => ({ ...s, limits: { memory: 1 } }) }, /^R5\.40: .* left limits in .* as \{"memory":1\}, expected missing$/);
  await fails(upgrade, { unit: (t) => `${t}# extra\n` }, /^R5\.40: .*quadlet unit different: line 7 is "# extra", expected ""$/);
  await fails(upgrade, { keepsOldImage: true }, new RegExp(`R5\\.38: after gh nibfin upgrade --yes nibfin-host runs ${OLD_REF}, expected ${NEW_REF} \\(settings\\.json names ${NEW_REF}\\)`));
  await fails(upgrade, { changesLogin: true }, /^R6\.22: .* settings\.json keys env$/);
});

test('upgrade: an opened pull request fails R5.38 and is removed again', async () => {
  const r = await fails(upgrade, { opensPull: true }, /^R5\.38: .* must change no repository, but o\/exec has pull request #77, nibfin\/upgrade at c9 \(before: no such branch\)$/);
  equal(r.repo(EXEC).pulls.find((p) => p.number === 77)?.state, 'closed');
  ok(!r.repo(EXEC).branches.has('nibfin/upgrade'));
});

test('upgrade: a second run that restarts nibfin-host fails R5.38', async () => {
  await fails(upgrade, { secondRestarts: true }, /^R5\.38: a second .* must not restart nibfin-host, whose container started at/);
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

test('upgrade: a pending App permission is accepted with its link; any unconfirmed item is not', async () => {
  const pending = `the installation on o has not accepted checks; its admin accepts them at ${LINK}`;
  const only = await run(upgrade, { note: pending });
  equal(only.out.status, 'passed', only.out.reason);
  ok(only.out.reason.endsWith(`; not accepted yet, with the link printed: ${pending}`), only.out.reason);
  const mixed = await fails(upgrade, { note: pending, openItems: ['restart nibfin-host-1-e2e.service: inactive'] }, /^R5\.38: the read-back .* has \[not confirmed\] restart nibfin-host-1-e2e\.service: inactive; R5\.38: gh nibfin upgrade --yes exited 1: /);
  equal(mixed.upgrades.length, 1, 'no second run after one that did not apply');

  const c = new Check();
  judgeUpgradeEnd(c, { code: 1, stdout: 'notes:\n  - the installation on o has not accepted checks', stderr: 'not_applied: x' });
  deepEqual(c.problems, ['R5.40: gh nibfin upgrade --yes printed no GitHub link with the permission note: the installation on o has not accepted checks']);
  const other = new Check();
  judgeUpgradeEnd(other, { code: 1, stdout: `notes:\n  - ${pending}`, stderr: 'worker_missing: x' });
  match(other.problems.join(), /^R5\.38: gh nibfin upgrade --yes exited 1: [^]*worker_missing/);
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

/** A made-up nibfin-core compare: answers each call with `answer`, which may throw, and records the paths. */
function compareGithub(answer: { status?: number; data?: object } | Error) {
  const paths: string[] = [];
  const github = {
    rest: async <T>(_method: string, path: string) => {
      paths.push(path);
      if (answer instanceof Error) throw answer;
      return { status: answer.status ?? 200, data: (answer.data ?? {}) as T, headers: new Headers() };
    },
  };
  return { github, paths };
}

test('compareCommits: nibfin-core ancestry places a commit outside the window, and never guesses', async () => {
  const worker = 'c'.repeat(40);
  const place = (answer: Parameters<typeof compareGithub>[0]) => compareCommits(compareGithub(answer).github, worker, NEW_SHA);
  const call = compareGithub({ data: { status: 'ahead' } });
  deepEqual(await compareCommits(call.github, worker, NEW_SHA), { at: 'behind' });
  deepEqual(call.paths, [`/repos/taco3064/nibfin-core/compare/${worker}...${NEW_SHA}?per_page=1`]);
  deepEqual(await place({ data: { status: 'identical' } }), { at: 'current' });
  const reason = async (answer: Parameters<typeof compareGithub>[0]) => {
    const p = await place(answer);
    return p.at === 'unmatched' ? p.reason : p.at;
  };
  match(await reason({ data: { status: 'behind' } }), /^c{40} is ahead of a{40}.*\(compare: behind\)$/);
  match(await reason({ data: { status: 'diverged', ahead_by: 2, behind_by: 3 } }), /diverged.*ahead_by 2, behind_by 3/);
  match(await reason({ status: 404 }), /returned 404/);
  match(await reason(new Error('GitHub returned 500')), /failed: GitHub returned 500/);
  const stop = new AbortController();
  stop.abort(new Error('stopped'));
  await rejects(compareCommits(compareGithub(new Error('stopped')).github, worker, NEW_SHA, stop.signal), /stopped/);
});

test('placeAgainstImage: the compare is read only for a commit outside the listed window', async () => {
  const [newer, older] = ['e'.repeat(40), 'd'.repeat(40)];
  const image = { digest: 'sha256:' + 'd'.repeat(64), newSha: NEW_SHA, commits: [newer, NEW_SHA, older] };
  const far = 'f'.repeat(40);
  const inWindow = compareGithub({ data: { status: 'ahead' } });
  for (const [commit, want] of [
    [NEW_SHA, 'current'],
    [older, 'behind'],
    [newer, 'unmatched'],
    [null, 'unmatched'],
    ['abc', 'unmatched'],
  ] as const)
    equal((await placeAgainstImage(inWindow.github, { commit }, image))?.at, want, String(commit));
  deepEqual(inWindow.paths, []);
  const outside = compareGithub({ data: { status: 'ahead' } });
  deepEqual(await placeAgainstImage(outside.github, { commit: far }, image), { at: 'behind' });
  equal(outside.paths.length, 1);
  equal(await placeAgainstImage(outside.github, { error: 'boom' }, image), undefined);
  equal(await placeAgainstImage(outside.github, { commit: far }, { error: 'boom' }), undefined);
  equal(outside.paths.length, 1);
});
