import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecResult } from '../../src/host/exec.ts';
import type { HostServices } from '../../src/host/services.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, tail } from '../lib/check.ts';
import { nibfinFacts } from '../lib/github.ts';
import { imageRef, upgradeWithToken } from '../lib/host-image.ts';
import { judgeCommandImage, readMain, requireCurrentImage } from '../lib/image.ts';
import { parseReadBack, readInPlace, setupWithToken, withCloudflare } from './setup.ts';

/** What a command's output says about the image it took: its `pull image` item and, for `upgrade`, its `image:` line. */
export function takenDigests(stdout: string): { item?: string; line?: string } {
  const item = parseReadBack(stdout)
    .items.map((i) => /^pull image ghcr\.io\/taco3064\/nibfin@(sha256:[0-9a-f]{64}):/.exec(i.text)?.[1])
    .find((d) => d !== undefined);
  const line = /^\s*image:\s*ghcr\.io\/taco3064\/nibfin@(sha256:[0-9a-f]{64})\s*$/m.exec(stdout)?.[1];
  return { ...(item ? { item } : {}), ...(line ? { line } : {}) };
}

/**
 * `runner add`, `setup` and `upgrade` take the same image (Proposal R8.7). The gate installs a
 * `gh nibfin` built from source at the target commit with no pinned digest (`installGhNibfin`), and
 * by R8.7 (R5.6) such a build takes the newest signed GHCR main image at the moment each command
 * runs: each is judged against GHCR `:main` read right before and right after it. The Release-pinned
 * part of R8.7 (a Release-installed `gh nibfin`) is not tested by e2e; see docs/reference.md. `runner add` ran in the `nibfin` step, which
 * recorded its digest and readings. The other two run here, where everything is already current, and
 * name their digest only in their own output: `setup` only when there is nothing for it to repair,
 * and `upgrade` only when it would not move nibfin-host to another image.
 */
export function imageDigest(host: Pick<HostServices, 'cloudflareEnv' | 'fetch' | 'appReadToken' | 'appGithub'>): Scenario {
  return {
    id: 'image-digest',
    rules: ['R8.7'],
    platforms: ['linux'],
    requires: ['nibfin'],
    async run(ctx) {
      const c = new Check();
      const notReached: string[] = [];
      const { imageDigest: digest, mainAtInit } = nibfinFacts(ctx);
      const taken = new Set<string>();
      const judge = (command: string, d: string, around: unknown) => {
        taken.add(d);
        const judged = judgeCommandImage(command, d, around);
        if ('precondition' in judged) notReached.push(judged.precondition.reason);
        if ('mismatch' in judged) c.fail('R8.7', judged.mismatch);
      };
      judge('runner add', digest, mainAtInit);

      /** Runs a command between two reads of `:main` and judges the digest its output names. */
      const runAndJudge = async (command: string, withLine: boolean, run: () => Promise<ExecResult>) => {
        const before = await readMain(host.fetch);
        const r = await run();
        const around = { before, after: await readMain(host.fetch) };
        const { item, line } = takenDigests(r.stdout);
        if (item === undefined || (withLine && line === undefined))
          return c.fail(
            'R8.7',
            `the output of ${command} (exit code ${r.code}) has no ${item === undefined ? '"pull image" item' : 'image: line'} with a digest: ${tail(r)}`,
          );
        if (withLine && line !== item) c.fail('R8.7', `${command} names two images: ${item} in its "pull image" item and ${line} in its image: line`);
        judge(command, item, around);
      };
      const commands = await withCloudflare(host, ctx, async (env, hide) => {
        const token = env.CLOUDFLARE_API_TOKEN ?? '';
        const inPlace = await readInPlace(host, ctx, env, { login: await ctx.ownerLogin(), id: await ctx.ownerId() });
        if ('status' in inPlace) notReached.push(hide(inPlace.reason));
        else await runAndJudge('setup --yes', false, () => setupWithToken(ctx, token, hide));
        const moved = await requireCurrentImage(digest, host.fetch);
        if (moved) notReached.push(`${moved.reason}; upgrade was not run`);
        else await runAndJudge('upgrade --yes', true, () => upgradeWithToken(ctx, token, hide));
        return { status: 'passed', reason: '' };
      });
      if (commands.status !== 'passed') notReached.push(`${commands.reason}; setup and upgrade were not run`);

      for (const d of taken) {
        const v = await ctx.gh(['attestation', 'verify', `oci://${imageRef(d)}`, '--repo', 'taco3064/nibfin-core']);
        c.that(v.code === 0, 'R8.7', `gh attestation verify of ${imageRef(d)} exited ${v.code}: ${tail(v, 400)}`);
      }
      // What was not reached comes first, so it is not read as a product mismatch.
      if (notReached.length) return { status: 'failed', reason: [...notReached, ...c.problems].join('; ') };
      return c.outcome(
        `runner add, setup --yes and upgrade --yes each took ${digest}, which GHCR :main was right before and right after each, and its attestation verifies against nibfin-core`,
      );
    },
  };
}

/** Files named gh-nibfin (an installed extension binary) anywhere under `dir`. */
function installedBinaries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory() && /^gh-nibfin(\.exe)?$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

/** Lines of gh-nibfin's CI that would publish a Release. */
export function releaseSteps(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter(
      (l) =>
        /\bgh\s+release\b|action-gh-release|goreleaser/i.test(l) ||
        /\/releases(?!\/download\/)(?!\/latest\/download\/)\b/.test(l),
    )
    .map((l) => l.trim());
}

export const extensionReleases: Scenario = {
  id: 'extension-releases',
  rules: ['R8.9'],
  platforms: ['linux'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const home = ctx.workPath('ext-home');
    rmSync(home, { recursive: true, force: true });
    // gh keeps extensions under $XDG_DATA_HOME/gh; this never touches the local install.
    const env = { XDG_DATA_HOME: home };
    const list = async () => {
      const r = await ctx.gh(['extension', 'list'], { env });
      if (r.code !== 0) throw new Error(`gh extension list exited ${r.code}: ${tail(r, 200)}`);
      return r.stdout;
    };
    if (/\bnibfin\b/.test(await list())) {
      return {
        status: 'failed',
        reason:
          'precondition not reached: the isolated gh extension directory already lists nibfin, so XDG_DATA_HOME did not isolate it',
      };
    }
    const latest = await ctx.github.rest<{ tag_name?: string }>(
      'GET',
      '/repos/taco3064/gh-nibfin/releases/latest',
      undefined,
      [404],
    );
    if (latest.status === 404) {
      const r = await ctx.gh(['extension', 'install', 'taco3064/gh-nibfin'], { env });
      c.that(
        r.code !== 0,
        'R8.9',
        `gh extension install taco3064/gh-nibfin succeeded although gh-nibfin has no Release: ${tail(r, 300)}`,
      );
      c.that(
        !/\bnibfin\b/.test(await list()),
        'R8.9',
        'gh extension list shows nibfin after an install without a Release',
      );
      const bins = installedBinaries(home);
      c.that(!bins.length, 'R8.9', `an install without a Release left ${bins.join(', ')}`);
    } else {
      const tag = String(latest.data.tag_name);
      const r = await ctx.gh(['extension', 'install', 'taco3064/gh-nibfin'], { env });
      c.that(r.code === 0, 'R8.9', `gh extension install taco3064/gh-nibfin exited ${r.code}: ${tail(r, 300)}`);
      c.that((await list()).includes(tag), 'R8.9', `gh extension list does not show the latest Release ${tag}`);
      const u = await ctx.gh(['extension', 'upgrade', 'nibfin'], { env });
      c.that(
        u.code === 0 && (await list()).includes(tag),
        'R8.9',
        `gh extension upgrade nibfin left ${tag} (exit ${u.code}: ${tail(u, 200)})`,
      );
    }
    const wf = ctx.workPath('gh-nibfin', '.github', 'workflows');
    const files = existsSync(wf) ? readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)) : [];
    c.that(files.length > 0, 'R8.9', `the gh-nibfin clone has no CI workflows under .github/workflows`);
    for (const f of files) {
      const hits = releaseSteps(readFileSync(join(wf, f), 'utf8'));
      c.that(!hits.length, 'R8.9', `gh-nibfin CI ${f} publishes Releases: ${hits.slice(0, 3).join(' | ')}`);
    }
    const how =
      latest.status === 404
        ? 'without a Release gh extension install fails and installs nothing'
        : 'install and upgrade use the latest Release';
    return c.outcome(`${how}; gh-nibfin CI (${files.join(', ')}) does not publish Releases`);
  },
};
