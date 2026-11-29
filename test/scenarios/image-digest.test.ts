import { deepEqual, equal, match } from 'node:assert/strict';
import { test } from 'node:test';
import type { MainReading } from '../../scenarios/lib/image.ts';
import { imageDigest } from '../../scenarios/management/image-release.ts';
import type { RunContext } from '../../src/types.ts';
import { ctxFor } from './sim.ts';

const PIN = 'sha256:' + '1'.repeat(64);
const OTHER = 'sha256:' + '2'.repeat(64);
const NOW = 'sha256:' + '3'.repeat(64);

/** image-digest over complete nibfin facts with these readings around init; `gh` answers attestation verify. */
async function run(mainAtInit: unknown, opts: { pin?: string; gh?: RunContext['gh'] } = {}) {
  const base = ctxFor({
    nibfin: {
      commands: [],
      executionPr: 5,
      peerPr: 3,
      hostBefore: {},
      runnerCount: 4,
      imageDigest: opts.pin ?? PIN,
      ...(mainAtInit === undefined ? {} : { mainAtInit }),
    },
  });
  const gh: string[][] = [];
  const ctx: RunContext = {
    ...base,
    gh: async (args, o) => {
      gh.push(args);
      return opts.gh ? opts.gh(args, o) : { code: 0, stdout: '', stderr: '' };
    },
  };
  // GHCR :main now is another digest: the scenario must not read it.
  const urls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(null, { status: 200, headers: { 'docker-content-digest': NOW } });
  };
  try {
    return { out: await imageDigest.run(ctx), gh, urls };
  } finally {
    globalThis.fetch = real;
  }
}

const same = (d: string): { before: MainReading; after: MainReading } => ({ before: { digest: d }, after: { digest: d } });

test('image-digest: readings around init equal to the pin pass, though GHCR :main moved later in the run', async () => {
  const { out, gh, urls } = await run(same(PIN));
  equal(out.status, 'passed', out.reason);
  equal(
    out.reason,
    `init pinned ${PIN}, GHCR :main was ${PIN} right before and right after init, and its attestation verifies against nibfin-core`,
  );
  deepEqual(gh, [['attestation', 'verify', `oci://ghcr.io/taco3064/nibfin@${PIN}`, '--repo', 'taco3064/nibfin-core']]);
  deepEqual(urls, []);
});

test('image-digest: equal readings with a different pin are an R8.7 failure naming both', async () => {
  const { out } = await run(same(OTHER));
  equal(out.status, 'failed');
  equal(out.reason, `R8.7: init pinned ${PIN}, but GHCR :main was ${OTHER} right before and right after init`);
});

test('image-digest: :main moving while init ran is a precondition naming both readings and the pin', async () => {
  const { out, urls } = await run({ before: { digest: OTHER }, after: { digest: PIN } });
  equal(out.status, 'failed');
  match(out.reason, /^precondition not reached: GHCR :main moved while init ran: /);
  match(out.reason, new RegExp(`${OTHER} right before, ${PIN} right after; init pinned ${PIN}`));
  equal(out.reason.includes('R8.7:'), false, out.reason);
  deepEqual(urls, []);
});

test('image-digest: a missing or failed reading is a precondition naming the cause', async () => {
  const none = (await run(undefined)).out;
  equal(none.status, 'failed');
  match(none.reason, /^precondition not reached: the nibfin provisioning step recorded no GHCR :main reading right before init/);
  const noAfter = (await run({ before: { digest: PIN } })).out;
  match(noAfter.reason, /^precondition not reached: .*no GHCR :main reading right after init/);
  const malformed = (await run({ before: 'x', after: { digest: PIN } })).out;
  match(malformed.reason, /^precondition not reached: .*no GHCR :main reading right before init/);
  const failed = (await run({ before: { digest: PIN }, after: { error: 'GHCR HEAD taco3064/nibfin:main returned 500' } })).out;
  equal(failed.status, 'failed');
  match(
    failed.reason,
    /^precondition not reached: reading GHCR :main right after init failed: GHCR HEAD taco3064\/nibfin:main returned 500; init pinned sha256:1+;/,
  );
  const failedBefore = (await run({ before: { error: 'GHCR token request returned 503' }, after: { digest: PIN } })).out;
  match(failedBefore.reason, /right before init failed: GHCR token request returned 503/);
});

test('image-digest: a failed attestation verify is still reported, next to a pass or a precondition', async () => {
  const refuse: RunContext['gh'] = async () => ({ code: 1, stdout: '', stderr: 'no attestations found' });
  const held = (await run(same(PIN), { gh: refuse })).out;
  equal(held.status, 'failed');
  match(held.reason, /^R8\.7: gh attestation verify of ghcr\.io\/taco3064\/nibfin@sha256:1+ exited 1: no attestations found$/);
  const moved = (await run({ before: { digest: OTHER }, after: { digest: PIN } }, { gh: refuse })).out;
  match(moved.reason, /^precondition not reached: GHCR :main moved.*; R8\.7: gh attestation verify .* exited 1: no attestations found$/);
  const mismatch = (await run(same(OTHER), { gh: refuse })).out;
  match(mismatch.reason, /^R8\.7: gh attestation verify .*; R8\.7: init pinned sha256:1+, but GHCR :main was sha256:2+/);
});
