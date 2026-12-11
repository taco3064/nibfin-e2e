import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecResult } from '../../src/host/exec.ts';
import { createServices } from '../../src/host/services.ts';
import type { GhNibfinOptions, RunContext } from '../../src/types.ts';
import { imageDigest, takenDigests } from '../../scenarios/management/image-release.ts';
import { context, routes } from './fake.ts';

const PIN = 'sha256:' + '1'.repeat(64);
const OTHER = 'sha256:' + '2'.repeat(64);
const SECRET = 'made-up-secret-value';
const ref = (d: string) => `ghcr.io/taco3064/nibfin@${d}`;
const same = (d: string) => ({ before: { digest: d }, after: { digest: d } });
const item = (d: string) => `  [confirmed] pull image ${ref(d)}: present\n`;
const UPGRADE = `image: ${ref(PIN)}\ncommit: ${'a'.repeat(40)}\nitems:\n${item(PIN)}`;

interface Options {
  mainAtInit?: unknown;
  upgrade?: Partial<ExecResult>;
  /** GHCR `:main` at each read of it; the last one stays. An error status is a number. */
  main?: (string | number)[];
  gh?: RunContext['gh'];
}

/** image-digest over a complete account; `commands` and `verified` record what it ran. */
async function run(o: Options = {}) {
  const main = [...(o.main ?? [PIN])];
  const web = routes({
    'GET /token': { token: 'anon' },
    'HEAD /v2/taco3064/nibfin/manifests/main': () => {
      const now = main.length > 1 ? main.shift() : main[0];
      return typeof now === 'number' ? { status: now } : { status: 200, headers: { 'docker-content-digest': now as string } };
    },
  });
  const { env } = createServices('/none', () => {}, {});
  const commands: { args: string[]; options?: GhNibfinOptions }[] = [];
  const verified: string[] = [];
  const mainAtInit = 'mainAtInit' in o ? o.mainAtInit : same(PIN);
  const facts = { commands: [], hostBefore: {}, runnerCount: 4, imageDigest: PIN, ...(mainAtInit === undefined ? {} : { mainAtInit }) };
  const ctx = context(web.github, {
    facts: () => facts,
    secretValues: () => [SECRET],
    ghNibfin: async (args, options) => {
      commands.push({ args, options });
      return { code: 0, stdout: UPGRADE, stderr: '', ...o.upgrade };
    },
    gh: async (args, options) => {
      verified.push(args.join(' '));
      return o.gh ? o.gh(args, options) : { code: 0, stdout: '', stderr: '' };
    },
  });
  const out = await imageDigest({ env, fetch: web.fetchFn }).run(ctx);
  ok(!out.reason.includes(SECRET));
  return { out, ran: commands.map((c) => c.args.join(' ')), commands, verified };
}

const verify = (d: string) => `attestation verify oci://${ref(d)} --repo taco3064/nibfin-core`;

test('image-digest: runner add and upgrade that take the signed :main image pass, verified once', async () => {
  const { out, ran, verified, commands } = await run();
  equal(out.status, 'passed', out.reason);
  match(out.reason, new RegExp(`^runner add and upgrade --yes each took ${PIN}, which GHCR :main was`));
  deepEqual(ran, ['upgrade --yes']);
  deepEqual(verified, [verify(PIN)]);
  equal(commands[0]?.options?.env, undefined);
});

test('image-digest: each command that takes another digest fails R8.7 naming it and both digests', async () => {
  const wrong = await run({ upgrade: { stdout: UPGRADE.replaceAll(PIN, OTHER) } });
  equal(wrong.out.reason, `R8.7: upgrade --yes took ${OTHER}, but GHCR :main was ${PIN} right before and right after it`);
  deepEqual(wrong.verified, [verify(PIN), verify(OTHER)]);
  equal((await run({ mainAtInit: same(OTHER) })).out.reason, `R8.7: runner add took ${PIN}, but GHCR :main was ${OTHER} right before and right after it`);
  const split = (await run({ upgrade: { stdout: UPGRADE.replace(PIN, OTHER) } })).out;
  equal(split.reason, `R8.7: upgrade --yes names two images: ${PIN} in its "pull image" item and ${OTHER} in its image: line`);
});

test('image-digest: an output without a digest fails R8.7 and quotes it without any private value', async () => {
  const none = (await run({ upgrade: { code: 1, stdout: '', stderr: `image_unverified for ${SECRET}` } })).out;
  equal(none.status, 'failed');
  match(none.reason, /^R8\.7: the output of upgrade --yes \(exit code 1\) has no "pull image" item with a digest: image_unverified for \[secret value removed by nibfin-e2e\]$/);
  match((await run({ upgrade: { stdout: item(PIN) } })).out.reason, /^R8\.7: the output of upgrade --yes \(exit code 0\) has no image: line with a digest: /);
  deepEqual(takenDigests('image: ghcr.io/taco3064/nibfin:main\n'), {});
});

test('image-digest: :main moving during a command, or an unread one, is a precondition naming the command', async () => {
  // The reads are: the check before upgrade, then around upgrade.
  const moved = (await run({ main: [PIN, PIN, OTHER] })).out;
  match(moved.reason, new RegExp(`^precondition not reached: GHCR :main moved while upgrade --yes ran: ${PIN} right before, ${OTHER} right after; upgrade --yes took ${PIN}`));
  match((await run({ main: [PIN, 500, PIN] })).out.reason, /^precondition not reached: reading GHCR :main right before upgrade --yes failed: .* returned 500/);
  match((await run({ mainAtInit: undefined })).out.reason, /^precondition not reached: no GHCR :main reading was recorded right before runner add; runner add took/);
  const add = (await run({ mainAtInit: { before: { digest: OTHER }, after: { digest: PIN } } })).out;
  match(add.reason, /^precondition not reached: GHCR :main moved while runner add ran: /);
  ok(!add.reason.includes('R8.7'));
});

test('image-digest: upgrade is not run once :main moved past the image nibfin-host runs', async () => {
  const { out, ran } = await run({ main: [OTHER] });
  deepEqual(ran, []);
  match(out.reason, /^precondition not reached: GHCR :main is sha256:2+, runner add took sha256:1+; .*; upgrade was not run$/);
});

test('image-digest: a failed attestation verify is reported, also next to a precondition', async () => {
  const gh: RunContext['gh'] = async () => ({ code: 1, stdout: '', stderr: 'no attestations found' });
  match((await run({ gh })).out.reason, /^R8\.7: gh attestation verify of ghcr\.io\/taco3064\/nibfin@sha256:1+ exited 1: no attestations found$/);
  match((await run({ gh, main: [OTHER] })).out.reason, /^precondition not reached: .*; R8\.7: gh attestation verify .* exited 1: no attestations found$/);
});
