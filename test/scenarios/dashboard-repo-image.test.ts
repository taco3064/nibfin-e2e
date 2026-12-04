// The repo view's image check (Proposal R9.15, R9.4, R1.14): the view is judged against the
// image `gh nibfin status -R --json` reports for this host's nibfin-host, compared with the digest
// provisioning recorded, after a bounded wait for the image to be drawn. A failure names the
// image text the view showed, the image status reported and the provisioning digest.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { digestHex12, repoImageProblems, shownImageText, statusImage } from '../../scenarios/dashboard/checks.ts';
import { browserLaunchOptions, registerIssueEngine, repoImageRead } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const A = `sha256:${'6e13d623e6a5'}${'0'.repeat(52)}`;
const B = `sha256:${'abcdef012345'}${'1'.repeat(52)}`;
const REF_A = `ghcr.io/taco3064/nibfin@${A}`;
const REF_B = `ghcr.io/taco3064/nibfin@${B}`;

test('statusImage reads the image nibfin-host runs, with the host error, and never latestImage', () => {
  const doc = (nibfinHost: unknown, nibfin: unknown = {}) => ({ latestImage: { ref: REF_B }, nibfin, host: { nibfinHost } });
  deepEqual(statusImage(doc({ image: REF_A })), { ref: REF_A });
  deepEqual(statusImage(doc({ installed: null, error: { code: 'machine_stopped', message: 'not running' } })), {
    error: 'machine_stopped: not running',
  });
  deepEqual(statusImage(doc(undefined, { hostError: { code: 'host_unreadable', message: 'no podman' } })), {
    error: 'host_unreadable: no podman',
  });
  deepEqual(statusImage(doc({})), {});
  deepEqual(statusImage({ latestImage: { ref: REF_B }, image: { ref: REF_B } }), {});
  deepEqual(statusImage(null), {});
});

test('digestHex12 takes the leading hex after sha256:', () => {
  equal(digestHex12(REF_A), '6e13d623e6a5');
  equal(digestHex12(A), '6e13d623e6a5');
  equal(digestHex12('ghcr.io/taco3064/nibfin:latest'), undefined);
});

test('matching view, status and provisioning give no problems', () => {
  deepEqual(repoImageProblems({ shown: `Image Latest image ${REF_A}`, status: { ref: REF_A }, provisioned: A }), []);
});

test('a view with no image text names its image label, the status image and the provisioning digest', () => {
  const problems = repoImageProblems({
    shown: 'Issues Image Reading the host… Workflows',
    status: { ref: REF_A },
    provisioned: A,
  });
  equal(problems.length, 1);
  match((problems[0] ?? ''), /the repo view shows no image or digest text found, near "Image Reading the host… Workflows"/);
  ok((problems[0] ?? '').includes(`status --json reports ${REF_A}`));
  ok((problems[0] ?? '').includes(`provisioning recorded ${A}`));
  equal(shownImageText('Issues only'), 'no image or digest text found');
});

test('a view showing another digest names that digest', () => {
  const problems = repoImageProblems({ shown: `Image ${REF_B}`, status: { ref: REF_A }, provisioned: A });
  equal(problems.length, 1);
  ok((problems[0] ?? '').startsWith(`the repo view shows ${REF_B}; status --json reports ${REF_A}`));
});

test('a status image that differs from provisioning is named, even when the view shows it', () => {
  const problems = repoImageProblems({ shown: `Image ${REF_B}`, status: { ref: REF_B }, provisioned: A });
  deepEqual(problems, [`status --json reports ${REF_B} for this host's nibfin-host, provisioning recorded ${A}`]);
});

test('a status with no image falls back to the provisioning digest and names the host error', () => {
  const problems = repoImageProblems({
    shown: 'Image Unknown',
    status: { error: 'machine_stopped: not running' },
    provisioned: A,
  });
  equal(problems.length, 2);
  match((problems[0] ?? ''), /near "Image Unknown"; status --json reports no image \(error "machine_stopped: not running"\); provisioning recorded/);
  match((problems[1] ?? ''), /status --json reports no image \(error "machine_stopped: not running"\) for this host's nibfin-host/);
});

test('a missing provisioning fact is named instead of matching an empty digest', () => {
  const problems = repoImageProblems({ shown: `Image ${REF_A}`, status: { ref: REF_A }, provisioned: '' });
  deepEqual(problems, [
    `status --json reports ${REF_A} for this host's nibfin-host, provisioning recorded no image digest (the provisioning fact is missing)`,
  ]);
});

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/** Launches Chrome as `dashboard-draw-wait.test.ts` does, with its own short profile directory. */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(join(ROOT, '.e2e-work', 'tb-img'), childEnv(process.env), {});
  try {
    return await chromium.launchPersistentContext(profileDir, { ...options, channel: 'chrome' });
  } catch (error) {
    let path: string;
    try {
      path = execFileSync('which', ['google-chrome'], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error(`cannot launch Google Chrome: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    }
    return chromium.launchPersistentContext(profileDir, { ...options, executablePath: path });
  }
}

before(async () => {
  try {
    context = await launch();
    page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(5000);
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

/** A page whose Image card reads the host, then (after `drawMs`, if given) shows `ref`. */
async function imageCard(ref: string, drawMs?: number): Promise<Page> {
  if (!page) throw new Error('no page');
  const draw =
    drawMs === undefined
      ? ''
      : `setTimeout(() => { document.getElementById('img').innerHTML = 'Latest image <code>${ref}</code>'; }, ${drawMs});`;
  await page.setContent(
    `<!doctype html><html><body><section><h2>Image</h2><p id="img">Reading the host…</p></section><script>${draw}</script></body></html>`,
  );
  return page;
}

test('an image drawn late is read once it is drawn, and passes', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await imageCard(REF_A, 1500);
  const started = Date.now();
  const shown = await repoImageRead(p, digestHex12(REF_A), 10_000);
  ok(Date.now() - started < 8000, 'the read continues as soon as the image is drawn');
  deepEqual(repoImageProblems({ shown, status: { ref: REF_A }, provisioned: A }), []);
});

test('an image never drawn ends at the bound and names what the view showed', async (t) => {
  if (skipped) return t.skip(skipped);
  const p = await imageCard(REF_A);
  const started = Date.now();
  const shown = await repoImageRead(p, digestHex12(REF_A), 1000);
  const took = Date.now() - started;
  ok(took >= 900 && took < 5000, `the wait ends at its bound (${took} ms)`);
  const problems = repoImageProblems({ shown, status: { ref: REF_A }, provisioned: A });
  equal(problems.length, 1);
  match((problems[0] ?? ''), /^the repo view shows no image or digest text found, near "Image Reading the host…"; status --json reports ghcr\.io\/taco3064\/nibfin@sha256:6e13d623e6a5/);
});
