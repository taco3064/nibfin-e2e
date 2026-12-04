// The upgrade and image-switch scenarios over a simulated product that follows or breaks the rules
// (Proposal R5.38, R5.40, R5.55, R6.22), and the starting state the harness makes for them.
import { deepEqual, doesNotMatch, equal, match, ok, throws } from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { Check } from '../../scenarios/lib/check.ts';
import { unitFile, withUnitImage } from '../../scenarios/lib/host-image.ts';
import { imageSwitch } from '../../scenarios/management/image-switch.ts';
import { judgeUpgradeEnd, upgrade } from '../../scenarios/management/upgrade.ts';
import { CLOUDFLARE_ENV_BLANK } from '../../scenarios/lib/worker-gist.ts';
import { EXEC } from './kit.ts';
import { CF_TOKEN, LINK, NEW_REF, NEW_SHA, OLD_REF, upgradeSim } from './upgrade-sim.ts';
import type { Deviations } from './upgrade-sim.ts';

async function run(which: typeof upgrade | typeof imageSwitch, d: Deviations = {}) {
  const sim = upgradeSim(d);
  const before = { settings: sim.nibfin.settings(), unit: readFileSync(unitFile(sim.kit.env, 1), 'utf8') };
  const out = await which(() => sim.kit, sim.services).run(sim.ctx);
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
  ok(!r.out.reason.includes(CF_TOKEN));
  r.restored();
  return r;
}

test('upgrade: a product that follows the rules passes and leaves nibfin-host as it was', async () => {
  const r = await run(upgrade);
  equal(r.out.status, 'passed', r.out.reason);
  match(r.out.reason, new RegExp(`the Worker went from the build c{40} to ${NEW_SHA}; no repository changed, and a second upgrade changed nothing$`));
  r.restored();
  equal(statSync(r.nibfin.file).mode & 0o777, 0o600);
  // Two commands, each with the API token as its only Cloudflare value; the first does not wait for the limit again.
  const env = { ...Object.fromEntries(CLOUDFLARE_ENV_BLANK.map((k) => [k, ''])), CLOUDFLARE_API_TOKEN: CF_TOKEN };
  deepEqual(r.upgrades, [{ limitWaited: true, env }, { env }]);
  // The Worker is asked without a credential, and Cloudflare is only read.
  deepEqual([...r.sent].sort(), [`api.cloudflare.com Bearer ${CF_TOKEN}`, 'nibfin-1.test.workers.dev null']);
  ok(r.web.calls.every((c) => c.startsWith('GET ')));
});

test('upgrade: a Worker that was already current passes and says that no redeploy was seen', async () => {
  const r = await run(upgrade, { workerCurrent: true });
  equal(r.out.status, 'passed', r.out.reason);
  match(r.out.reason, /the Worker already reported a{40}, so no redeploy was seen in this run/);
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
  await fails(upgrade, { workerStaysBehind: true }, /^R5\.38: .*GET \/live reports the build c{40}, expected a{40}/);
  await fails(upgrade, { losesVariable: true }, /^R5\.38: .* must keep the Worker's settings, but its variables are .*NIBFIN_APP_SLUG/);
  await fails(upgrade, { changesLogin: true }, /^R6\.22: .* settings\.json keys env$/);
});

test('upgrade: an opened pull request fails R5.38 and is removed again', async () => {
  const r = await fails(upgrade, { opensPull: true }, /^R5\.38: .* must change no repository, but o\/exec has pull request #77, nibfin\/upgrade at c9 \(before: no such branch\)$/);
  equal(r.repo(EXEC).pulls.find((p) => p.number === 77)?.state, 'closed');
  ok(!r.repo(EXEC).branches.has('nibfin/upgrade'));
});

test('upgrade: a second run that restarts nibfin-host or deploys the Worker fails R5.38', async () => {
  await fails(upgrade, { secondRestarts: true }, /^R5\.38: a second .* must not restart nibfin-host, whose container started at/);
  await fails(upgrade, { secondDeploys: true }, /^R5\.38: a second .* must not deploy the Worker, whose latest deployment was d2 .* and is d3/);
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
  const mixed = await fails(upgrade, { openItems: [APPROVE, 'restart nibfin-host-1.service: inactive'] }, /^R5\.38: the read-back .* has \[not confirmed\] restart nibfin-host-1\.service: inactive; R5\.38: gh nibfin upgrade --yes exited 1: /);
  equal(mixed.upgrades.length, 1, 'no second run after one that did not apply');

  const c = new Check();
  judgeUpgradeEnd(c, { code: 1, stdout: '  [not confirmed] approve the new permissions: not approved', stderr: 'not_applied: x' });
  deepEqual(c.problems, ['R5.40: gh nibfin upgrade --yes printed no GitHub link for the permission item: approve the new permissions: not approved']);
  const other = new Check();
  judgeUpgradeEnd(other, { code: 1, stdout: `  [not confirmed] ${APPROVE}`, stderr: 'worker_missing: x' });
  match(other.problems.join(), /^R5\.38: gh nibfin upgrade --yes exited 1: .*worker_missing/);
});

test('a job that ended before upgrade changed the settings is not exercised and fails', async () => {
  await fails(upgrade, { jobSeconds: 1 }, /^R5\.40: not exercised: .* before settings\.json was seen to name/);
  await fails(imageSwitch, { jobSeconds: 1 }, /^R5\.55: not exercised: .* before settings\.json was seen to name/);
});

test('a starting state that is not reached is a precondition, not a product failure', async () => {
  for (const which of [upgrade, imageSwitch]) {
    const env = await run(which, { noCloudflare: true });
    deepEqual(env.out, { status: 'failed', reason: 'precondition not reached: missing environment variable CLOUDFLARE_API_TOKEN' });
    const none = await fails(which, { noEarlier: true }, /^precondition not reached: R5\.\d+: .*no earlier image .* verifies against .*no attestations found/);
    deepEqual(none.calls.filter((c) => c.argv[0] === 'systemctl'), []);
    // Each step of putting the earlier image there can fail; whatever was written is put back.
    for (const failsOnce of ['pull', 'daemon-reload', 'restart'] as const) {
      const r = await fails(which, { failsOnce }, new RegExp(`^precondition not reached: R5\\.\\d+: nibfin-host-1 with a job on the earlier image ${OLD_REF}: .*${failsOnce} refused$`));
      equal(r.upgrades.length, 0);
    }
  }
});

test('a nibfin-host that never connects on the earlier image is a precondition, and the restore does not wait for its link', async () => {
  for (const which of [upgrade, imageSwitch])
    for (const downOnEarlier of ['link', 'service'] as const) {
      const r = await fails(which, { downOnEarlier }, new RegExp(`^precondition not reached: R5\\.\\d+: nibfin-host-1 with a job on the earlier image ${OLD_REF}: .*to connect to the Worker after its restart`));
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
  await fails(imageSwitch, { openItems: ['restart nibfin-host-1.service: inactive'] }, /^precondition not reached: R5\.55: the upgrade did not finish: R5\.38: .*inactive/);
});

test('no reason of the two scenarios names a deleted rule', async () => {
  for (const which of [upgrade, imageSwitch]) doesNotMatch((await run(which, { keepsOldImage: true })).out.reason, /R5\.(1|54)\b/);
});
