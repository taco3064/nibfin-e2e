import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import type { LinuxHostState } from '../../src/host/hoststate.ts';
import type { RuleId, Scenario } from '../../src/types.ts';
import { message } from '../lib/check.ts';
import { Checks } from '../lib/checks.ts';
import { containerHistory } from '../lib/containers.ts';
import type { JobContainer, Projection } from '../lib/containers.ts';
import { hostText, readHostStatus } from '../lib/host-status.ts';
import { containerProblem, readHostContainer, readHostUnit, showText } from '../lib/host-unit.ts';
import type { Kit, KitFor } from '../lib/kit.ts';
import { IMAGE } from '../lib/observed-facts.ts';
import type { ObservedFacts } from '../lib/observed.ts';
import type { SandboxProvider } from '../lib/runner-env.ts';
import { homeVolume } from '../lib/volume.ts';

/** The host reads the checks make; tests replace them. Nothing here writes or follows a symlink. */
export interface HostFs {
  /** `lstat`: undefined when the path does not exist or cannot be read. */
  lstat(path: string): { ctimeMs: number; dir: boolean } | undefined;
  /** Entry names of a directory, or undefined. */
  readdir(path: string): string[] | undefined;
}

const quiet = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

export const hostFs: HostFs = {
  lstat: (p) =>
    quiet(() => {
      const s = lstatSync(p);
      return { ctimeMs: s.ctimeMs, dir: s.isDirectory() };
    }),
  readdir: (p) => quiet(() => readdirSync(p).sort()),
};

/**
 * Paths changed after `readAt`: each path that exists with a later ctime, and every such
 * entry under a directory (by `lstat`, so symlinks are not followed).
 */
export function changedSince(fs: HostFs, paths: string[], readAt: number): string[] {
  const out: string[] = [];
  const visit = (p: string) => {
    const s = fs.lstat(p);
    if (!s) return;
    if (s.ctimeMs > readAt) out.push(p);
    if (s.dir) for (const name of fs.readdir(p) ?? []) visit(join(p, name));
  };
  for (const p of paths) visit(p);
  return out;
}

/** Entries directly in each directory whose ctime is after `readAt`; the directory itself is not counted. */
export function newEntries(fs: HostFs, dirs: string[], readAt: number): string[] {
  return dirs.flatMap((d) =>
    (fs.readdir(d) ?? []).map((n) => join(d, n)).filter((p) => (fs.lstat(p)?.ctimeMs ?? 0) > readAt),
  );
}

/** The top-level entries of a package directory, with each `@scope/<name>` entry too. */
export function packageEntries(fs: HostFs, dir: string): string[] {
  return (fs.readdir(dir) ?? []).flatMap((n) => {
    const p = join(dir, n);
    return n.startsWith('@') && fs.lstat(p)?.dir ? [p, ...(fs.readdir(p) ?? []).map((m) => join(p, m))] : [p];
  });
}

/** A mount of the named Podman volume: its name, or a source path inside `/volumes/<name>/`. */
export const mountsVolume = (mounts: Projection['mounts'], name: string) =>
  mounts.some((m) => m.source === name || m.source.includes(`/volumes/${name}/`));

const under = (path: string, base: string) => path === base || path.startsWith(base.endsWith('/') ? base : `${base}/`);

/** Whether a container's whole command is `nibfin host run`, whatever init or directory comes before the program. */
export const runsHost = (command: string[]): boolean => /(^|[\s/])nibfin host run$/.test(command.join(' '));

/** The stages that run no agent; the watch of the observed fixture leaves them out, so only Podman's event log has them. */
const LIGHT_STAGES = ['route', 'finish'];

/** The fixture's containers whose image the event log does not show to be `ref`: another image, or none that could be read. */
export function stageImages(history: JobContainer[], ref: string): { other: string[]; unread: string[] } {
  const name = (c: JobContainer) => `${c.stage ?? '(no stage)'} container ${c.container.slice(0, 12)}`;
  return {
    other: history
      .filter((c) => c.image !== undefined && c.image !== ref)
      .map((c) => `${name(c)} runs ${c.image}`),
    unread: [
      ...LIGHT_STAGES.filter((s) => !history.some((c) => c.stage === s)).map((s) => `no ${s} container`),
      ...history.filter((c) => c.image === undefined).map((c) => `${name(c)} names no image`),
    ],
  };
}

/** A host command's result; a program that cannot start gives exit -1 with the reason. */
const tryExec = async (kit: Kit, argv: string[]) => {
  try {
    return await kit.exec(argv);
  } catch (error) {
    return { code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
};

const list = (xs: string[], none = 'none') => (xs.length ? xs.join(', ') : none);

const isProvider = (p: unknown): p is SandboxProvider => p === 'scripted' || p === 'claude';

/**
 * Proposal R5.9: the host needs only Podman, nibfin-host and a CLI login; it does not install Core,
 * and every Job runs the Core inside the Nibfin image. Proposal R5.7: nibfin-host itself and every
 * container of the observed fixture, `route` and `finish` included, run the Nibfin image by the
 * installed digest. The login checks expect the home volume of the provider the observed Jobs ran on;
 * the Claude CLI login itself is checked only when they ran on Claude, in a run with real AI (Proposal
 * R8.27). Reads the host (status, systemd, Podman, /proc and lstat metadata) and writes nothing.
 */
export function hostRequirements(kitFor: KitFor, fs: HostFs = hostFs, home: string = homedir()): Scenario {
  return {
    id: 'host-requirements',
    rules: ['R5.7', 'R5.9'],
    platforms: ['linux'],
    requires: ['nibfin', 'observed-job'],
    async run(ctx) {
      const kit = kitFor(ctx);
      const c = new Checks(kit.secrets());
      const nibfin = kit.facts('nibfin') ?? {};
      const before = nibfin.hostBefore as LinuxHostState | undefined;
      const digest = typeof nibfin.imageDigest === 'string' ? nibfin.imageDigest : undefined;
      const f = (kit.facts('observed-job') ?? {}) as unknown as ObservedFacts;
      if (
        !c.hold(
          'R5.9',
          'the host state before runner add has a read time and the PATH directories',
          before?.platform === 'linux' && typeof before.readAt === 'number' && Array.isArray(before.pathDirs),
          before
            ? `readAt=${String(before.readAt)}, pathDirs ${Array.isArray(before.pathDirs) ? before.pathDirs.length : 'absent'}`
            : 'no hostBefore',
        ) ||
        !before
      ) {
        return c.outcome();
      }
      const readAt = before.readAt;
      const ref = digest === undefined ? undefined : `${IMAGE}@${digest}`;
      const expected = `expected ${ref ?? 'a pinned digest, but the nibfin step recorded none'}`;
      /** A read that fails is a failed check naming why, and the checks that need it are left out. */
      const reads = async <T>(rule: RuleId, what: string, read: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await read();
        } catch (error) {
          c.hold(rule, what, false, message(error));
          return undefined;
        }
      };

      // 1. nibfin-host, running as a container of the Nibfin image and not as a program on the host.
      const status = await reads('R5.9', 'gh nibfin status reads nibfin-host', () => readHostStatus(kit.ghNibfin));
      if (status) {
        const h = status.nibfinHost;
        c.hold(
          'R5.9',
          'gh nibfin status reports nibfin-host installed with an active service',
          h?.installed === true && h.service === 'active',
          hostText(status),
        );
        c.hold(
          'R5.7',
          'gh nibfin status reports the installed image',
          ref !== undefined && h?.image === ref,
          `${h?.image ?? 'no image'}, ${expected}`,
        );
      }
      const unit = await reads('R5.9', "nibfin-host's user service can be read", () => readHostUnit(kit));
      if (unit) c.hold('R5.9', `the user service ${unit.unit} is active`, unit.ActiveState === 'active', showText(unit));
      const container = await reads('R5.9', "nibfin-host's container can be read", () => readHostContainer(kit));
      if (container) {
        c.hold(
          'R5.9',
          `the container ${container.name} runs nibfin host run`,
          runsHost(container.command),
          container.command.join(' '),
        );
        c.hold(
          'R5.7',
          `the container ${container.name} runs the installed image`,
          ref !== undefined && container.image === ref,
          `${container.image}, ${expected}`,
        );
        const what = `the container ${container.name} is running in the cgroup of its user service`;
        if (unit) {
          const problem = await reads('R5.9', what, async () => (await containerProblem(kit, unit, container)) ?? '');
          if (problem !== undefined) c.hold('R5.9', what, problem === '', problem || `container ${container.id}`);
        } else c.hold('R5.9', what, false, 'not reachable: the user service could not be read');
      }

      // 2. Podman.
      const version = await tryExec(kit, ['podman', '--version']);
      c.hold(
        'R5.9',
        'podman --version exits 0 on the host',
        version.code === 0,
        version.code === 0 ? version.stdout.trim() : `exit ${version.code}`,
      );
      const which = await tryExec(kit, ['which', 'podman']);
      const podmanPath = which.stdout.trim().split('\n')[0] ?? '';
      c.hold(
        'R5.9',
        'podman is on the host PATH from before runner add',
        which.code === 0 && before.pathDirs.some((d) => normalize(d) === dirname(normalize(podmanPath))),
        which.code === 0 ? podmanPath : 'which podman found nothing',
      );
      const images = f.jobImages ?? [];
      c.hold(
        'R5.9',
        'Podman reported the Shape, Deliver and Review Job containers',
        images.length >= 3,
        `${images.length} Job containers`,
      );

      // 3. CLI login in a Podman volume.
      // The Jobs mount the home volume of the provider they ran on: `scripted` on a normal run,
      // Claude in a run with real AI. Only a Claude Job has a CLI login to check (Proposal R8.27).
      const mounts = f.projection?.mounts ?? [];
      const provider = isProvider(f.provider) ? f.provider : undefined;
      let volumeNote = 'volume unknown (no provider)';
      let notExercised = '';
      if (provider === undefined) {
        c.hold(
          'R5.9',
          'the observed-job facts name the provider the Jobs ran on',
          false,
          `no provider in the observed-job facts (${f.provider === undefined ? 'absent' : JSON.stringify(f.provider)})`,
        );
      } else {
        const volume = homeVolume(provider);
        volumeNote = `volume ${volume} (${provider})`;
        const inspected = await tryExec(kit, ['podman', 'volume', 'inspect', volume]);
        c.hold(
          'R5.9',
          `the Shape Job mounts the Podman volume ${volume}`,
          mountsVolume(mounts, volume),
          `expected ${volume} for provider ${provider}; mounts: ${list(mounts.map((x) => `${x.source}:${x.destination}`))}`,
        );
        c.hold(
          'R5.9',
          `podman volume inspect ${volume} exits 0`,
          inspected.code === 0,
          `exit ${inspected.code} (provider ${provider})`,
        );
        if (provider === 'claude') {
          c.hold(
            'R5.9',
            'the login volume holds the Claude CLI login',
            f.loginAfter?.exists === true && f.loginAfter.hasToken === true,
            f.loginAfter
              ? `settings.json ${f.loginAfter.exists ? 'exists' : 'missing'}, token ${f.loginAfter.hasToken ? 'set' : 'unset'}`
              : 'no login facts',
          );
        } else {
          notExercised = `R5.9: the login volume holds the Claude CLI login: not exercised: the observed Jobs ran on ${provider}, not Claude (Proposal R8.27); `;
        }
      }
      const cliPaths = [
        join(home, '.claude'),
        join(home, '.claude.json'),
        join(home, '.codex'),
        ...[kit.env.CLAUDE_CONFIG_DIR, kit.env.CODEX_HOME].filter((p): p is string => !!p),
      ];
      const hostMounts = mounts.filter((x) => cliPaths.some((p) => under(x.source, p)));
      c.hold(
        'R5.9',
        'no Job mount comes from a host CLI home',
        hostMounts.length === 0,
        list(hostMounts.map((x) => x.source)),
      );
      const changedLogin = changedSince(fs, cliPaths, readAt);
      c.hold(
        'R5.9',
        'no CLI credential or config file appeared or changed on the host after runner add',
        changedLogin.length === 0,
        `looked at ${cliPaths.join(', ')}; changed: ${list(changedLogin)}`,
      );

      // 4. No Core on the host.
      const binDirs = [
        ...new Set([...before.pathDirs, join(home, '.local', 'bin'), '/usr/local/bin'].map((d) => normalize(d))),
      ];
      const newBins = newEntries(fs, binDirs, readAt);
      c.hold(
        'R5.9',
        'nothing appeared or changed in the host program directories after runner add',
        newBins.length === 0,
        `looked in ${binDirs.length} directories (${binDirs.join(', ')}); new: ${list(newBins)}`,
      );
      const pkgDirs: string[] = [];
      const npm = await tryExec(kit, ['npm', 'root', '-g']);
      if (npm.code === 0 && npm.stdout.trim()) pkgDirs.push(npm.stdout.trim());
      const site = await tryExec(kit, ['python3', '-m', 'site', '--user-site']);
      if (site.code === 0 && site.stdout.trim() && fs.lstat(site.stdout.trim())?.dir) pkgDirs.push(site.stdout.trim());
      const newPkgs = pkgDirs.flatMap((d) => packageEntries(fs, d)).filter((p) => (fs.lstat(p)?.ctimeMs ?? 0) > readAt);
      c.hold(
        'R5.9',
        'no package appeared or changed in the global npm root or the Python user site after runner add',
        newPkgs.length === 0,
        `looked in ${list(pkgDirs, 'no npm root or Python user site')}; new: ${list(newPkgs)}`,
      );

      // 5. The image of every container of the observed fixture.
      const others = images
        .map((image, i) => ({ image, name: f.jobs?.[i]?.stage ?? `container ${i + 1}` }))
        .filter((j) => j.image !== ref)
        .map((j) => `${j.name} runs ${j.image}`);
      c.hold(
        'R5.7',
        'every agent Job container runs the installed image',
        ref !== undefined && images.length > 0 && others.length === 0,
        `${expected}; other images: ${list(others)}`,
      );
      c.hold(
        'R5.7',
        'the Job log names the installed image',
        ref !== undefined && f.shapeLog?.imageRef === ref,
        `${f.shapeLog?.imageRef ?? 'no "Nibfin image:" line'}, ${expected}`,
      );
      const everyStage = 'every container of the observed fixture, route and finish included, runs the installed image';
      const history = await reads('R5.7', everyStage, async () => {
        if (f.issue === undefined) throw new Error('not reachable: the observed-job facts name no Issue');
        return (await containerHistory(kit.exec, f.repo, readAt)).filter((x) => x.issue === f.issue);
      });
      const seen = history && ref !== undefined ? stageImages(history, ref) : { other: [], unread: [] };
      if (history) {
        const where = `podman events of ${f.repo}#${f.issue} since ${new Date(readAt).toISOString()}`;
        const unread = seen.unread.length ? `not reachable in ${where}: ${seen.unread.join(', ')}` : '';
        c.hold(
          'R5.7',
          everyStage,
          ref !== undefined && !seen.other.length && !seen.unread.length,
          [expected, seen.other.join(', '), unread].filter(Boolean).join('; '),
        );
      }
      const foreign = [...new Set([...others, ...seen.other])];
      c.hold(
        'R5.9',
        'each Job uses the Core in the image',
        ref !== undefined && images.length > 0 && foreign.length === 0,
        `${expected}; other images: ${list(foreign)}`,
      );

      return c.outcome(
        `nibfin-host ${unit?.unit ?? 'service not read'}, container ${container?.id ?? 'not read'}; ${volumeNote}; ${binDirs.length} program and ${pkgDirs.length} package directories checked. ${notExercised}`,
      );
    },
  };
}
