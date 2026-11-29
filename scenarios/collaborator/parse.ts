import { createHash } from 'node:crypto';
import { HOOK_ACCEPTED, HOOK_REFUSED } from '../../src/host/config.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { redact } from '../lib/check.ts';

/** The fixed parts of a runner request Issue body (Proposal R5.58, R5.61). */
export interface RequestBody {
  marker: boolean;
  sshKeyIds: string[];
  deployKeys: string[];
}

export function parseRequestBody(body: string | null | undefined): RequestBody {
  const lines = (body ?? '').split(/\r?\n/).map((l) => l.trim());
  return {
    marker: lines.includes('<!-- nibfin:runner-request -->'),
    sshKeyIds: lines.flatMap((l) => /^ssh-key-id:\s*(\S+)$/.exec(l)?.[1] ?? []),
    deployKeys: lines.filter((l) => /^deploy-key:/.test(l)).map((l) => l.replace(/^deploy-key:\s*/, '')),
  };
}

/** The workflow's answer comment (Proposal R5.59); undefined when the body is not one. */
export interface RegistrationComment {
  requester: string;
  sshKeyId: string;
  expiresAt: string;
  armored: boolean;
}

export function parseRegistrationComment(body: string | null | undefined): RegistrationComment | undefined {
  const text = body ?? '';
  if (!text.trimStart().startsWith('<!-- nibfin:runner-registration -->')) return undefined;
  const field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)\\s*$`, 'm').exec(text)?.[1];
  const requester = field('requester');
  const sshKeyId = field('ssh-key-id');
  const expiresAt = field('expires-at');
  if (requester === undefined || sshKeyId === undefined || expiresAt === undefined) return undefined;
  const armored = /-----BEGIN AGE ENCRYPTED FILE-----[\s\S]+-----END AGE ENCRYPTED FILE-----/.test(text);
  return { requester, sshKeyId, expiresAt, armored };
}

/** The first two fields of an OpenSSH public key line (type and base64), without the comment. */
export const keyBody = (k: string) => k.trim().split(/\s+/).slice(0, 2).join(' ');

export interface Job {
  id: number;
  run_id: number;
  status: string;
  conclusion: string | null;
  labels: string[];
  runner_name: string | null;
  head_sha: string;
}

export type Classified =
  | { kind: 'accepted'; repo: string; sha: string; digest: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'invalid'; why: string };

/**
 * Classifies a finished Job on the peer's label from its log (Proposal R6.7).
 * Accepted: the hook's accepted line and a step ran. Refused: the Job failed, the hook
 * refused, and no step ran (`stepMarkers` are lines only a step prints).
 */
export function classifyJob(job: Job, log: string, peerRunners: string[], stepMarkers: string[]): Classified {
  if (job.status !== 'completed') return { kind: 'invalid', why: `job ${job.id} is ${job.status}` };
  if (!job.runner_name || !peerRunners.includes(job.runner_name)) {
    return {
      kind: 'invalid',
      why: `job ${job.id} ran on ${job.runner_name ?? 'no runner'}, not on the collaborator's Runners (${peerRunners.join(', ') || 'none'})`,
    };
  }
  const ranStep = stepMarkers.filter((m) => log.includes(m));
  const accepted = HOOK_ACCEPTED.exec(log);
  const refused = HOOK_REFUSED.exec(log);
  if (accepted && refused)
    return { kind: 'invalid', why: `job ${job.id} log has both an accepted and a refused hook line` };
  if (accepted) {
    if (!log.includes('Nibfin image:'))
      return { kind: 'invalid', why: `job ${job.id} was accepted but no step printed "Nibfin image:"` };
    if (accepted[2] !== job.head_sha)
      return {
        kind: 'invalid',
        why: `job ${job.id} was accepted for ${accepted[2]}, not the run's head ${job.head_sha}`,
      };
    return { kind: 'accepted', repo: accepted[1] as string, sha: accepted[2] as string, digest: accepted[3] as string };
  }
  if (refused) {
    if (job.conclusion !== 'failure')
      return { kind: 'invalid', why: `job ${job.id} was refused but concluded ${String(job.conclusion)}` };
    if (ranStep.length)
      return { kind: 'invalid', why: `job ${job.id} was refused but a step ran (${ranStep.join(', ')})` };
    return { kind: 'refused', reason: (refused[1] as string).trim() };
  }
  return { kind: 'invalid', why: `job ${job.id} (${String(job.conclusion)}) log has no Nibfin hook line` };
}

/** `nibfin-shared-runner.yml` with one comment line appended: the only change. */
export function tamperTemplate(text: string, nonce: string): string {
  return `${text}${text.endsWith('\n') ? '' : '\n'}# e2e tampered ${nonce}\n`;
}

/** A well-formed digest no attestation exists for. */
export const unsignedDigest = (nonce: string) =>
  `sha256:${createHash('sha256').update(`nibfin-e2e ${nonce}`).digest('hex')}`;

/** The index of the single `IMAGE_REF:` line with a digest in `nibfin-job.yml`; throws on zero or several. */
function imageRefLine(lines: string[]): number {
  const at = lines.flatMap((l, i) => (/^\s*IMAGE_REF:.*@sha256:[0-9a-f]{64}\s*$/.test(l) ? [i] : []));
  if (at.length !== 1)
    throw new Error(`nibfin-job.yml has ${at.length} IMAGE_REF lines with a digest, expected exactly one`);
  return at[0] as number;
}

/** `nibfin-job.yml` with only the digest on its single `IMAGE_REF:` line replaced. */
export function replaceDigest(text: string, digest: string): string {
  const lines = text.split('\n');
  const i = imageRefLine(lines);
  lines[i] = (lines[i] as string).replace(/sha256:[0-9a-f]{64}/, digest);
  return lines.join('\n');
}

/** The digest pinned on the single `IMAGE_REF:` line of `nibfin-job.yml`. */
export function pinnedDigest(text: string): string {
  const lines = text.split('\n');
  return (/sha256:[0-9a-f]{64}/.exec(lines[imageRefLine(lines)] as string) as RegExpExecArray)[0];
}

/** A workflow outside the official template that targets the collaborator's Runners. */
export function rogueWorkflow(branch: string, peerId: number, nonce: string): string {
  return [
    'name: e2e rogue',
    'on:',
    '  push:',
    `    branches: [${JSON.stringify(branch)}]`,
    'jobs:',
    '  rogue:',
    `    runs-on: [self-hosted, "nibfin-${peerId}"]`,
    '    steps:',
    `      - run: echo e2e-rogue-step-${nonce}`,
    '',
  ].join('\n');
}

/** What R5.64 asks of the collaborator's `status --json`; returns the problems found. */
export function checkStatus(doc: unknown, peerRunnerCount: number, ownerRunnerNames: string[]): string[] {
  const problems: string[] = [];
  const runners = (doc as { host?: { runners?: { githubNeedsAdmin?: unknown; runners?: unknown } } } | null)?.host
    ?.runners;
  if (runners === undefined) return ['status --json has no .host.runners'];
  if (runners.githubNeedsAdmin !== true)
    problems.push(`.host.runners.githubNeedsAdmin is ${JSON.stringify(runners.githubNeedsAdmin)}, expected true`);
  if (!Array.isArray(runners.runners)) return [...problems, '.host.runners.runners is not an array'];
  const list = runners.runners as {
    slot?: unknown;
    name?: unknown;
    active?: unknown;
    listed?: unknown;
    status?: unknown;
  }[];
  if (list.length !== peerRunnerCount)
    problems.push(`.host.runners.runners lists ${list.length} Runners, expected the collaborator's ${peerRunnerCount}`);
  list.forEach((r, i) => {
    const at = `.host.runners.runners[${i}] (${String(r.slot)})`;
    if (r.active !== true) problems.push(`${at}.active is ${JSON.stringify(r.active)}, expected true`);
    if (r.listed !== false) problems.push(`${at}.listed is ${JSON.stringify(r.listed)}, expected false`);
    if (r.status !== undefined)
      problems.push(`${at}.status is ${JSON.stringify(r.status)}, expected none (GitHub's state needs admin)`);
    if (typeof r.name === 'string' && ownerRunnerNames.includes(r.name))
      problems.push(`${at} is the Owner's registration ${r.name}`);
  });
  return problems;
}

/** The fields of a request Issue an R5.58 count message names. */
interface ListedIssue {
  number: number;
  created_at: string;
  state: string;
  state_reason: string | null;
  user: { login: string };
}

/**
 * R5.58's message when `runner add` did not leave exactly one request Issue: every Issue
 * counted, with its creation time, state and author; every Issue the read returned but left
 * out of the count, with its creation time and why (another phase's request, or one listed
 * before the command); and the command's start and exit. A reader can then see whether the
 * counted Issues were all opened while the command ran (a duplicate request, not a
 * miscount) and that none left out belongs to this command.
 */
export function requestIssueCount(
  issues: ListedIssue[],
  login: string,
  startedAt: number,
  exitedAt: number,
  leftOut: { issue: Pick<ListedIssue, 'number' | 'created_at'>; why: string }[] = [],
): string {
  const listed =
    issues
      .map(
        (i) => `#${i.number} (created ${i.created_at}, ${i.state}/${String(i.state_reason)}, by ${i.user.login})`,
      )
      .join(', ') || 'none';
  const left = leftOut.map((l) => `#${l.issue.number} (created ${l.issue.created_at}, ${l.why})`).join(', ') || 'none';
  return `R5.58: expected exactly one "Nibfin runner request" Issue by ${login}, found ${issues.length}: ${listed}; left out: ${left}; runner add ran from ${new Date(startedAt).toISOString()} to ${new Date(exitedAt).toISOString()}`;
}

/** An official Nibfin image reference; the same text works as a grep -E pattern and a RegExp. */
export const IMAGE_REFERENCE = 'ghcr\\.io/taco3064/nibfin@sha256:[0-9a-f]{64}';

/** The image references seen on the collaborator's host, or why none was. */
export type PeerImages = { digests: string[]; where: string } | { unobserved: string };

type Output = Pick<ExecResult, 'code' | 'stdout' | 'stderr'>;
const stderrTail = (r: Output) => redact(r.stderr.trim().slice(-300));

/**
 * The images the collaborator's `runner add` rendered its hook template from, taken from a
 * `grep -rhoE` over the hook directory and from the command's own output. grep prints
 * matches it found even when it also hit an unreadable file (exit 2), so only its output
 * decides whether something was seen; its error is added beside it.
 */
export function peerImages(grep: Output, command: Output, hookDir: string): PeerImages {
  const find = (text: string) => text.match(new RegExp(IMAGE_REFERENCE, 'g')) ?? [];
  const inHook = find(grep.stdout);
  const inCommand = [...find(command.stdout), ...find(command.stderr)];
  const grepError = grep.code !== 0 && grep.code !== 1 ? `grep exited ${grep.code}: ${stderrTail(grep)}` : '';
  if (!inHook.length && !inCommand.length)
    return {
      unobserved: `no image reference in ${hookDir} or the runner add output${grepError ? `; ${grepError}` : ''}`,
    };
  const where = [inHook.length ? hookDir : '', inCommand.length ? 'runner add output' : ''].filter(Boolean).join(', ');
  return {
    digests: [...new Set([...inHook, ...inCommand])],
    where: grepError ? `${where} (grep also reported: ${stderrTail(grep)})` : where,
  };
}

/** What a refusal of the official Job on main is judged against. */
export interface Compared {
  /** The digest on main's `nibfin-job.yml`, or the init digest when that read failed (`note` says why). */
  pinned: { digest: string; source: 'main' | 'init'; note?: string } | { error: string };
  /** GHCR `:main`, read when the refusal is judged. */
  latest: { digest: string } | { error: string };
  peer: PeerImages;
}

/**
 * The problem for a hook refusal of the official Job on main (Proposal R6.8). It keeps the
 * hook's reason in full and names what was compared. R6.7's comparison ignores only the
 * digest, so when GHCR `:main` has moved past main's pin the collaborator's template can be
 * newer than main's files: that is run state. Anything else stays an R6.8 failure.
 */
export function refusalProblem(input: { reason: string; mainSha: string } & Compared): string {
  const { reason, mainSha, pinned, latest, peer } = input;
  const pin =
    'error' in pinned
      ? `no digest could be read (${pinned.error})`
      : pinned.source === 'main'
        ? `${pinned.digest} (main's nibfin-job.yml)`
        : `${pinned.digest} (the init digest; reading main's nibfin-job.yml failed: ${pinned.note ?? 'unknown'})`;
  const peerPart =
    'digests' in peer
      ? `the collaborator's runner add rendered from ${peer.digests.join(', ')} (${peer.where})`
      : `the image the collaborator's runner add rendered from could not be observed: ${peer.unobserved}`;
  if ('digest' in pinned && 'digest' in latest && pinned.digest !== latest.digest)
    return redact(
      `run state: the official Job on main (${mainSha}) was refused: ${reason}; GHCR :main is ${latest.digest}, main pins ${pin}, so the collaborator's runner add may have installed a newer template than main's files (Proposal R6.7 ignores only the digest); ${peerPart}. Next: rerun so main's files and the collaborator's runner add come from the same GHCR :main image.`,
    );
  const now = 'digest' in latest ? latest.digest : `could not be read: ${latest.error}`;
  return redact(
    `R6.8: the official Job on main was refused: ${reason}; compared: main ${mainSha} pins ${pin}, GHCR :main is ${now}; ${peerPart}. Next: the hook's installed template and main's nibfin-job.yml differ beyond the image digest; report it against gh-nibfin with these values.`,
  );
}
