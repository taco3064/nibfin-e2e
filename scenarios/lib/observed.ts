import type { StepOutcome } from '../../src/types.ts';
import { watchJobContainers } from './containers.ts';
import type { Projection, Watch } from './containers.ts';
import {
  DECOY_FILES,
  EXTEND_TEXT,
  PROBE_FILE,
  RULESYNC_FILES,
  SETTINGS_FILE,
  TASK_BODY,
  TOOLS,
  json,
} from './files.ts';
import type { Comment } from './fixture.ts';
import { excerpt, redact, redactDeep } from './checks.ts';
import {
  approvalRuleset,
  close,
  comments,
  deleteE2eRulesets,
  issueState,
  labels,
  openFixture,
  prepareFixture,
} from './fixture.ts';
import { markerOf } from './analysis.ts';
import { failWhenHeld, heldJobCheck } from './held-job.ts';
import type { HeldJobCheck } from './held-job.ts';
import { buildOutput, imageLine, initEvents, jobLog, jobRefOf } from './joblog.ts';
import type { InitEvent } from './joblog.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
import { parseProbe } from './probe.ts';
import { CLAUDE_VOLUME, inspectVolume, readLoginFacts, removeLoginKey, statVolume } from './volume.ts';
import type { LoginFacts, VolumeFile, VolumeInfo } from './volume.ts';
import { DEADLINE, remoteWait } from './waits.ts';
import { setRunnerProvider } from './runner-env.ts';
import type { SandboxProvider } from './runner-env.ts';
import type { ProviderRestart } from './runners.ts';

/** What the observed-job step saw; scenarios read it through `facts('observed-job')`. */
export interface ObservedFacts {
  repo: string;
  /** The provider every fixture Job ran on: `scripted`, or Claude in a run with real AI (Proposal R8.27). */
  provider: SandboxProvider;
  issue?: number;
  /** The Shape container's inspect projection. */
  projection?: Projection;
  /** The image of every fixture Job container the watch inspected, in start order (Proposal R5.9). */
  jobImages?: string[];
  /** The probe block of the published Shape, as key → values. */
  probe?: Record<string, string[]>;
  shapeLog?: { imageRef?: string; buildOutput?: string; init: InitEvent[]; job: string; host?: string };
  loginAfter?: LoginFacts;
  pr?: number;
  /** How the PR ended while the approval ruleset was in force. */
  finish?: { merged: boolean; approvalComment?: string };
  /** `podman volume inspect` of the login volume, read before the first Job. */
  loginVolume?: VolumeInfo | ReadError;
  /** Names, sizes and mtimes (never contents) of the login volume's files before Shape, after Shape and after Review. */
  volumeFiles?: {
    beforeJobs: VolumeFile[] | ReadError;
    afterShape?: VolumeFile[] | ReadError;
    afterJobs?: VolumeFile[] | ReadError;
  };
  /**
   * In a run with real AI, the settled switch of every Runner back to `scripted` after the
   * fixture: the harness's last Runner restart before the scenarios. Absent otherwise.
   */
  providerRestart?: ProviderRestart;
  /** The login settings after the Review Job. */
  loginAfterJobs?: LoginFacts | ReadError;
  /** Every agent Job container of the fixture in start order, with its projection: Shape, Deliver and Review, and extra-<k> for any other or repeated stage. */
  jobs?: ObservedJob[];
}

/** A read that failed; the message carries the command output. Scenarios needing it fail on it. */
export interface ReadError {
  error: string;
}

export interface ObservedJob {
  stage: string;
  id: string;
  projection?: Projection;
}

/** The result of `read`, or `{ error }` with its message: these reads never fail the step. */
async function attempt<T>(read: () => Promise<T>): Promise<T | ReadError> {
  try {
    return await read();
  } catch (error) {
    return { error: message(error) };
  }
}

/** The names the facts give the fixture's stages, by the containers' stage label. */
const STAGES = new Map([['shape', 'Shape'], ['deliver', 'Deliver'], ['review', 'Review']]);

/** Every container started so far, in start order, named by its stage label. */
export async function observedJobs(watch: Watch): Promise<ObservedJob[]> {
  const named = new Map<string, string>();
  const seen = new Set<string>();
  let extra = 0;
  for (const e of watch.events) {
    if (e.kind !== 'start' || named.has(e.id)) continue;
    const name = STAGES.get(e.labels.stage ?? '');
    named.set(e.id, name !== undefined && !seen.has(name) ? name : `extra-${++extra}`);
    if (name !== undefined) seen.add(name);
  }
  return Promise.all(
    [...named].map(async ([id, stage]) => {
      const projection = await watch.projection(id);
      return { stage, id, ...(projection ? { projection } : {}) };
    }),
  );
}

/** A local image named ghcr.io/taco3064/nibfin: its image id, names and repo digests. */
export interface LocalImage {
  id: string;
  names: string[];
  repoDigests: string[];
}

/** The local images named ghcr.io/taco3064/nibfin (`podman images`). */
export async function imagesNamed(kit: Pick<Kit, 'exec'>): Promise<LocalImage[]> {
  const r = await kit.exec(['podman', 'images', '--format', 'json', '--filter', 'reference=ghcr.io/taco3064/nibfin']);
  if (r.code !== 0) throw new Error(`podman images exited ${r.code}: ${r.stderr.trim().slice(-2000)}`);
  const list = JSON.parse(r.stdout || '[]') as { Id?: string; Names?: string[]; RepoDigests?: string[] }[];
  return list.map((i) => ({ id: i.Id ?? '', names: i.Names ?? [], repoDigests: i.RepoDigests ?? [] }));
}

/** Fails when the Issue went `pending` (no further stage will come), naming its state. */
async function notPending(kit: Kit, repo: string, n: number, stage: string): Promise<void> {
  if ((await labels(kit, repo, n)).includes('pending'))
    throw new Error(`the ${stage} stage ended with pending: ${await issueState(kit, repo, n)}`);
}

/**
 * Waits for the nth `died`; a failure, at the deadline or because the Issue's job stays held, names
 * the stage and the Issue's state.
 */
async function stageDied(
  kit: Kit,
  watch: Watch,
  held: HeldJobCheck,
  repo: string,
  n: number,
  count: number,
  stage: string,
  ms: number,
): Promise<void> {
  try {
    const what = `the ${stage} Job container of ${repo}#${n} to end`;
    await failWhenHeld(kit, watch, held, what, watch.died(count, ms, what));
  } catch (error) {
    throw new Error(`${message(error)}; ${await issueState(kit, repo, n)}`, { cause: error });
  }
}

/**
 * The line of a Nibfin PR comment saying the merge waits for an approving review
 * (Proposal R3.26). Nibfin's comments are known by their hidden marker, as their author is the
 * Nibfin App's bot and not the Owner; the harness never comments on a PR. The line must be about the merge and an
 * approving review (or approval) still missing; a Shape review comment mentioning the
 * "approved Shape" does not count. `secrets` are removed before the line is cut.
 */
export function missingApprovalLine(list: Comment[], secrets: string[] = []): string | undefined {
  const lines = list.filter((c) => markerOf(c.body) !== undefined).flatMap((c) => c.body.split('\n'));
  const line = lines.find(
    (l) => /approving review|approvals?\b/i.test(l) && /merg/i.test(l) && /wait|missing|requir|need|block/i.test(l),
  );
  return line === undefined ? undefined : excerpt(line.trim(), 300, secrets);
}

/** Stands in `jobImages` for a container that was gone before it could be inspected: its image is not known. */
export const NOT_INSPECTED = '(not inspected)';

/** The image of each started Job container, in start order; one gone before inspection shows as `NOT_INSPECTED`. */
export function jobImagesOf(watch: Pick<Watch, 'events' | 'projections'>): string[] {
  return watch.events
    .filter((e) => e.kind === 'start')
    .map((e) => watch.projections.get(e.id)?.imageName ?? NOT_INSPECTED);
}

/**
 * Runs one fixture through Shape → Deliver → Review and records what its Jobs ran with, for the
 * several scenarios that read it (Issue #299). Its Jobs run on the `scripted` provider's defaults;
 * in a run with real AI they run on Claude (Proposal R8.27): every slot is switched to Claude
 * after the fixture is prepared and back to `scripted` once the step ends, and a failed switch
 * back fails the step.
 */
export async function runObservedJob(kit: Kit, opts: { realAi?: boolean } = {}): Promise<StepOutcome> {
  if (!opts.realAi) return observe(kit, 'scripted', async () => {});
  let switched = false;
  const out = await observe(kit, 'claude', async () => {
    switched = true;
    await setRunnerProvider(kit, 'claude');
  });
  if (!switched) return out;
  try {
    // Holds only slot names, a provider and times, so it is merged after the facts were redacted.
    const providerRestart: ProviderRestart = await setRunnerProvider(kit, 'scripted');
    return { ...out, facts: { ...out.facts, providerRestart } };
  } catch (error) {
    const restore = redact(`putting the Runners back on scripted failed: ${message(error)}`, kit.secrets());
    return { ...out, status: 'failed', reason: out.status === 'failed' ? `${restore}; the step had also failed: ${out.reason}` : restore };
  }
}

async function observe(kit: Kit, provider: SandboxProvider, afterPrepare: () => Promise<void>): Promise<StepOutcome> {
  const repo = kit.sandbox.execution;
  const facts: ObservedFacts = { repo, provider };
  // Facts hold agent-written text (the probe block, branch paths, log lines), which GitHub
  // does not mask; every string is redacted before it leaves the step (Proposal R3.49).
  let watch: Watch | undefined;
  const out = () => {
    if (watch) facts.jobImages = jobImagesOf(watch);
    return redactDeep(facts, kit.secrets()) as unknown as Record<string, unknown>;
  };
  try {
    await prepareFixture(kit, repo, {
      files: [
        {
          path: SETTINGS_FILE,
          content: json({
            tools: TOOLS,
            skills: { shape: { mode: 'extend', path: '.nibfin/skills/shape-extend.md' } },
          }),
        },
        { path: '.nibfin/skills/shape-extend.md', content: EXTEND_TEXT },
        PROBE_FILE,
        ...RULESYNC_FILES,
        ...DECOY_FILES,
      ],
      ruleset: approvalRuleset(),
    });
    await afterPrepare();
    await removeLoginKey(kit.exec, 'enableAllProjectMcpServers');
    facts.loginVolume = await attempt(() => inspectVolume(kit.exec, CLAUDE_VOLUME));
    facts.volumeFiles = { beforeJobs: await attempt(() => statVolume(kit.exec, CLAUDE_VOLUME)) };

    const n = await openFixture(kit, repo, 'e2e observed job: add double(n)', TASK_BODY);
    facts.issue = n;
    watch = watchJobContainers(kit, repo, n);
    const held = heldJobCheck(kit, repo, n);

    // Shape.
    const starting = `the Shape Job container of ${repo}#${n} to start`;
    const shapeStart = await failWhenHeld(kit, watch, held, starting, watch.started(1, DEADLINE.shape, starting));
    facts.projection = await watch.projection(shapeStart.id);
    await stageDied(kit, watch, held, repo, n, 1, 'Shape', DEADLINE.shape);
    const all = (await comments(kit, repo, n)).map((c) => c.body).join('\n');
    const probe = parseProbe(all);
    facts.probe = probe ? Object.fromEntries(probe) : undefined;
    const ref = jobRefOf(shapeStart, repo, n);
    if (!ref) kit.log(`the labels of the Shape Job container ${shapeStart.id} name no job id, so its host log is not reachable`);
    else {
      const { job, text, resultError } = await jobLog(kit, ref, `observed-job-${n}-shape`);
      if (resultError) kit.log(`the record of the Shape job ${ref.id} was not read, so its host is not known: ${resultError}`);
      facts.shapeLog = {
        imageRef: imageLine(text),
        buildOutput: buildOutput(text),
        init: initEvents(text),
        job: job.id,
        ...(job.host === undefined ? {} : { host: job.host }),
      };
    }
    facts.loginAfter = await readLoginFacts(kit.exec);
    facts.volumeFiles.afterShape = await attempt(() => statVolume(kit.exec, CLAUDE_VOLUME));
    await notPending(kit, repo, n, 'Shape');

    // Deliver.
    await stageDied(kit, watch, held, repo, n, 2, 'Deliver', DEADLINE.deliver);
    await notPending(kit, repo, n, 'Deliver');
    const branch = `nibfin/issue-${n}`;
    const owner = repo.split('/')[0] as string;
    const pulls = await kit.github.list<{ number: number }>(
      `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    );
    facts.pr = pulls[0]?.number;
    if (facts.pr === undefined)
      throw new Error(`no pull request from ${branch} after Deliver; ${await issueState(kit, repo, n)}`);

    // Review, then the finish Job, whose outcome shows on the pull request.
    await stageDied(kit, watch, held, repo, n, 3, 'Review', DEADLINE.review);
    facts.volumeFiles.afterJobs = await attempt(() => statVolume(kit.exec, CLAUDE_VOLUME));
    facts.loginAfterJobs = await attempt(() => readLoginFacts(kit.exec));
    facts.jobs = await observedJobs(watch);
    const pr = facts.pr;
    const finishing = `PR #${pr} to merge or get Nibfin's comment about the missing approving review`;
    facts.finish = await remoteWait(
      kit,
      finishing,
      DEADLINE.finish,
      30_000,
      async () => {
        const { data } = await kit.github.rest<{ merged?: boolean }>('GET', `/repos/${repo}/pulls/${pr}`);
        if (data.merged) return { merged: true };
        const line = missingApprovalLine(await comments(kit, repo, pr), kit.secrets());
        if (line) return { merged: false, approvalComment: line };
        // No end yet: a held finish job, or a Review job that could not report, would never bring one.
        await held.check(finishing);
        return undefined;
      },
    );
    return {
      status: 'passed',
      reason: redact(
        `fixture ${repo}#${n} ran Shape, Deliver and Review; PR #${pr} ${facts.finish.merged ? 'merged' : 'waits for an approving review'}`,
        kit.secrets(),
      ),
      facts: out(),
    };
  } catch (error) {
    // Every failure after the Issue exists names its labels and latest comment.
    const state =
      facts.issue !== undefined && !message(error).includes(`#${facts.issue} labels`)
        ? `; ${await issueState(kit, repo, facts.issue)}`
        : '';
    return { status: 'failed', reason: redact(message(error) + state, kit.secrets()), facts: out() };
  } finally {
    watch?.stop();
    if (facts.issue !== undefined) await close(kit, repo, facts.issue).catch(() => {});
    await deleteE2eRulesets(kit, repo).catch(() => {});
  }
}
