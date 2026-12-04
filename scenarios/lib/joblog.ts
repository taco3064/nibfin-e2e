import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_STAGES } from './analysis.ts';
import { freeOfSecrets, redact } from './checks.ts';
import type { ContainerEvent } from './containers.ts';
import { errorLine, hostText, readHostStatus } from './host-status.ts';
import type { HostStatus } from './host-status.ts';
import { readHostLog, readIssueJobs } from './issue-jobs.ts';
import type { IssueJob } from './issue-jobs.ts';
import { message } from './kit.ts';
import type { Kit } from './kit.ts';
import { DEADLINE, remoteWait } from './waits.ts';

/** A Job known by its id, as its container's labels name it. */
export interface JobRef {
  id: string;
  repo: string;
  issue: number;
  stage: string;
}

/** The Job of an Issue's container, from its event's labels, or undefined when they lack the job id or the stage. */
export function jobRefOf(e: ContainerEvent, repo: string, issue: number): JobRef | undefined {
  const { job: id, stage } = e.labels;
  return id !== undefined && stage !== undefined ? { id, repo, issue, stage } : undefined;
}

export interface JobLog {
  /** What the sources gave of the Job; only the `JobRef` fields when its record could not be read. */
  job: IssueJob & { id: string };
  text: string;
  secretFound: boolean;
  /** Why the Job's record, with its times and result, could not be read. */
  resultError?: string;
}

/** The Worker keeps its job records for 24 hours (Proposal R4.58), so a Job with a record has its container's events in this span. */
const RECORD_AGE = 24 * 60 * 60_000;

/** Why nibfin-host may still have the job, or undefined when it is readable and no longer lists it. */
function stillListed(status: HostStatus, id: string): string | undefined {
  const h = status.nibfinHost;
  // An error means jobs may be missing from the list, so the job is not known to be gone.
  if (!h || h.installed !== true || h.service !== 'active') return 'its jobs could not be read';
  if (h.error) return `it reports ${errorLine(h.error)}`;
  const job = h.jobs.find((j) => j.id === id);
  return job && `the job is ${job.state}${job.code ? ` with ${job.code}` : ''}`;
}

/**
 * The host log of a Job, once nibfin-host no longer lists the job (it finishes its own steps and
 * reports to the Worker shortly after the container died), saved under `.e2e-work/logs/`. The
 * status is re-read up to DEADLINE.jobLog; a timeout names the state last read, with the code of a
 * held job. The Job's record comes from one more status read after that. The log is returned also
 * when the record could not be read: `resultError` then says why. The text is checked for secret
 * values first: the saved copy never holds one (each is replaced), and `secretFound` says so.
 */
export async function jobLog(kit: Kit, ref: JobRef, file: string): Promise<JobLog> {
  const what = `${ref.stage} job ${ref.id} of ${ref.repo}#${ref.issue}`;
  let last: { status: HostStatus; why?: string } | undefined;
  let fatal: unknown;
  try {
    await remoteWait(kit, `nibfin-host to finish the ${what}`, DEADLINE.jobLog, 10_000, async () => {
      try {
        const status = await readHostStatus(kit.ghNibfin);
        last = { status, why: stillListed(status, ref.id) };
        return last.why === undefined ? true : undefined;
      } catch (error) {
        fatal = error;
        throw error;
      }
    });
  } catch (error) {
    if (error === fatal || kit.signal.aborted || !last) throw error;
    throw new Error(`${message(error)}; last read: ${last.why}; ${hostText(last.status)}`, { cause: error });
  }
  const text = await readHostLog(kit, ref.id);
  const dir = join(kit.workDir, 'logs');
  mkdirSync(dir, { recursive: true });
  const secrets = kit.secrets();
  const secretFound = !freeOfSecrets(text, secrets);
  writeFileSync(join(dir, `${file}.log`), secretFound ? redact(text, secrets) : text);
  const out: JobLog = { job: { ...ref, state: 'done' }, text, secretFound };
  try {
    // Status reads the Worker and nibfin-host at the same time, so the output that first lacks the job
    // can hold records from before the job's own was written. nibfin-host drops a job only after the
    // Worker has its record, so a new read has it.
    const { jobs } = await readIssueJobs(kit, [ref.repo], kit.now() - RECORD_AGE);
    const job = jobs.find((x) => x.id === ref.id);
    if (job) out.job = { ...job, id: ref.id };
    else out.resultError = `no job record of the Worker belongs to the ${what}`;
  } catch (error) {
    out.resultError = message(error);
  }
  return out;
}

export interface InitEvent {
  model: string;
  mcpServers: { name: string; status: string }[];
}

/** The Claude CLI's `stream-json` `system`/`init` events kept in a Job log (Proposal R1.14). */
export function initEvents(log: string): InitEvent[] {
  const out: InitEvent[] = [];
  for (const line of log.split('\n')) {
    const i = line.indexOf('{');
    if (i < 0 || !line.includes('"init"')) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line.slice(i)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type !== 'system' || e.subtype !== 'init') continue;
    const servers = Array.isArray(e.mcp_servers) ? (e.mcp_servers as Record<string, unknown>[]) : [];
    out.push({
      model: String(e.model ?? ''),
      mcpServers: servers.map((s) => ({ name: String(s.name ?? ''), status: String(s.status ?? '') })),
    });
  }
  return out;
}

/** A printed `Nibfin image:` line naming a digest reference; an echoed script line (`$IMAGE_REF"`) never matches. */
const PRINTED_IMAGE = /Nibfin image: ([A-Za-z0-9][\w.\-/:]*@sha256:[0-9a-f]{64})(?=\s|$)/;

/**
 * The image reference nibfin-host prints in a Job's host log (`Nibfin image: <image>@sha256:<64 hex>`).
 * Only a printed digest reference counts, not a script line that names a variable there. ANSI codes
 * and a timestamp or BOM prefix do not stop a match.
 */
export function imageLine(log: string): string | undefined {
  for (const line of log.split(/\r?\n/)) {
    // eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters
    const m = PRINTED_IMAGE.exec(line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
    if (m) return m[1];
  }
  return undefined;
}

/** Output an image build would print; the host must never build (Proposal R8.2). */
export function buildOutput(log: string): string | undefined {
  return /STEP \d+\/\d+|podman build|docker build|buildah bud/.exec(log)?.[0];
}

/** Upper-snake cause codes such as `TOOL_INSTALL_FAILED`. */
export function causeCodes(text: string): string[] {
  return [...new Set(text.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [])];
}

/**
 * The agent Jobs of one Issue around a merge (Proposal R5.55): `before` lists those that started
 * before `mergedAt`, `next` is the first that started at or after it. Route and finish Jobs and
 * other Issues' Jobs are left out, and so is a Job whose start is not known.
 */
export function jobsAround(
  jobs: IssueJob[],
  repo: string,
  issue: number,
  mergedAt: string,
): { before: IssueJob[]; next?: IssueJob } {
  const merged = Date.parse(mergedAt);
  const start = (j: IssueJob) => Date.parse(j.startedAt ?? '');
  const mine = jobs
    .filter((j) => j.repo === repo && j.issue === issue && (AGENT_STAGES as readonly string[]).includes(j.stage))
    .sort((a, b) => start(a) - start(b));
  return { before: mine.filter((j) => start(j) < merged), next: mine.find((j) => start(j) >= merged) };
}
