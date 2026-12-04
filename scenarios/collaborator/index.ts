import { join } from 'node:path';
import type { Outcome, RunContext, Scenario, ScenarioOutcome } from '../../src/types.ts';
import { precondition, redact } from '../lib/check.ts';
import { whoami } from '../lib/github.ts';
import { registrationUser } from '../lib/runners.ts';
import { createProber } from './hook.ts';
import type { ProbeCase, ProbeResult } from './hook.ts';
import { hasLabel, message, registrations } from './observe.ts';
import type { Registration } from './observe.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import { checkStatus, keyBody, parseRequestBody, refusalProblem, requestIssueCount } from './parse.ts';
import {
  enterScenario,
  labelList,
  privatePhase,
  publicRegistration,
  publicRemoval,
  retire,
  takeOwnerChanges,
} from './phases.ts';
import type { Collision, LocalState, Registered, TakeOver } from './phases.ts';

const TEN_MINUTES = 10 * 60_000;
const base = { platforms: ['linux' as const], requires: ['collaborator'] };

function outcome(problems: string[], passed: string): Outcome {
  return problems.length ? { status: 'failed', reason: problems.join('; ') } : { status: 'passed', reason: passed };
}

const tail = (s: string) => redact(s.trim()).slice(-1500);
const names = (rs: Registration[]) => rs.map((r) => `${r.name} (${r.status})`).join(', ') || 'none';

/**
 * Why checks that need a collaborator Runner are not reached: `runner add` registered no Runner
 * with the collaborator's label. For `'public'`, the registration is the one shared public
 * registration made for collaborator-register, which judges it itself (R5.60); every scenario
 * that shares it uses this text. For `'private'`, it is collaborator-private's own private
 * `runner add`, so the hook probe on main was skipped, and the text also names any take-over or
 * collision of an Owner registration that command recorded. The text names the checks left out
 * first and lists what the registration observed, both of `runner add`'s output streams
 * included, so the original cause stays in the reason (R1.14). For the answer comment it gives
 * only whether one was found, never its body or the decrypted answer.
 */
function notRegistered(
  reg: Registered,
  checks: string,
  label: string,
  which: 'public' | 'private' = 'public',
): string {
  const stream = (out: string, name: string) => `${tail(out) || 'no output'} (${name})`;
  const output = `${stream(reg.command.stdout, 'stdout')}; ${stream(reg.command.stderr, 'stderr')}`;
  const issues = reg.issues.map((i) => `#${i.number} ${i.state}/${i.state_reason ?? 'none'}`).join(', ') || 'none';
  const run = reg.run ? `${reg.run.id} ${reg.run.conclusion ?? 'no conclusion'}` : 'none';
  const head =
    which === 'public'
      ? `${checks} not reached: the shared public registration made for collaborator-register ran runner add, which registered no Runner with the collaborator's label ${label}; collaborator-register reports the registration itself (R5.60)`
      : `${checks} not reached: collaborator-private's private runner add registered no Runner with the collaborator's label ${label}, so the hook probe on main was skipped`;
  const clashes = [...reg.takenOver.map(takeOver), ...reg.collided.map(collision)];
  return [
    head,
    `runner add exited ${reg.command.code}: ${output}`,
    `registrations before: ${names(reg.before)}; after: ${names(reg.after)}`,
    `request Issue: ${issues}`,
    `nibfin-runner-request.yml run: ${run}`,
    `registration answer comment: ${reg.answer ? 'found' : 'not found'}`,
    ...(which === 'private' ? [`take-overs and collisions: ${clashes.join('; ') || 'none'}`] : []),
  ].join('; ');
}

/** The exit code and the end of each output stream of a command, credentials hidden, also on exit 0. */
const output = (r: ExecResult) =>
  `exit ${r.code}; stdout: ${tail(r.stdout) || '(empty)'}; stderr: ${tail(r.stderr) || '(empty)'}`;
const slots = (reg: Registered) => `local slots: ${reg.localSlots.join(', ') || 'none'}`;
const takeOver = (t: TakeOver) =>
  `the collaborator's runner add took over the Owner registration ${t.before.name} (id ${t.before.id}): status ${t.before.status} -> ${t.after.status}, labels ${labelList(t.before)} -> ${labelList(t.after)}`;
const collision = (c: Collision) =>
  `new registration ${c.now.name} (id ${c.now.id}, labels ${labelList(c.now)}) has the name of the Owner registration id ${c.owner.id} (labels ${labelList(c.owner)}), which is ${c.ownerListed ? 'still listed' : 'no longer listed'}`;

/**
 * A failed outcome for checks that were not reached, keeping the failures of the checks that ran
 * first; with none, the precondition alone.
 */
function notReachedWith(problems: string[], notReached: string): Outcome {
  if (!problems.length) return precondition(notReached);
  return { status: 'failed', reason: `${problems.join('; ')}; precondition not reached: ${redact(notReached)}` };
}

/** R5.60 for one registration: registered and exited within 10 minutes of the request, the Issue closed completed. */
function registeredInTime(reg: Registered, login: string, problems: string[]): void {
  const issue = reg.issues[0];
  if (reg.command.code !== 0)
    problems.push(`R5.60: runner add exited ${reg.command.code}: ${tail(reg.command.stderr || reg.command.stdout)}`);
  // A collision or take-over of an Owner registration fails R5.60 even when the collaborator's own registration appeared.
  const clashes = [...reg.takenOver.map(takeOver), ...reg.collided.map(collision)];
  if (clashes.length)
    problems.push(`R5.60: ${clashes.join('; ')} (${slots(reg)}; runner add ${output(reg.command)})`);
  if (!reg.added.length) {
    const changed = clashes.length
      ? 'see the take-over or collision above'
      : reg.after.length === reg.before.length &&
          reg.after.every((a) =>
            reg.before.some((b) => b.id === a.id && b.name === a.name && b.status === a.status && labelList(b) === labelList(a)),
          )
        ? 'nothing changed on GitHub'
        : 'GitHub changed without a registration of the collaborator';
    problems.push(
      `R5.60: no new registration with the collaborator's label; registrations: ${names(reg.after)}; ${changed}; ${slots(reg)}${clashes.length ? '' : `; runner add ${output(reg.command)}`}`,
    );
  }
  if (!issue) return;
  const took = reg.exitedAt - Date.parse(issue.created_at);
  if (took > TEN_MINUTES)
    problems.push(
      `R5.60: runner add exited ${Math.round(took / 1000)} s after the request Issue was opened, more than 10 minutes`,
    );
  if (issue.state !== 'closed' || issue.state_reason !== 'completed') {
    problems.push(
      `R5.60: request Issue #${issue.number} is ${issue.state}/${String(issue.state_reason)}, expected closed as completed`,
    );
  }
  const named = reg.comments.some(
    (c) => c.user.login === login && reg.added.every((a) => (c.body ?? '').includes(a.name)),
  );
  if (reg.added.length && !named)
    problems.push(
      `R5.60: no comment by ${login} on #${issue.number} names the registered runner ${reg.added.map((a) => a.name).join(', ')}`,
    );
}

const sortedLabels = (r: Registration) =>
  r.labels
    .map((l) => l.name)
    .sort()
    .join(',') || 'none';

/**
 * R5.75 on the host the Owner and the collaborator share: every Owner registration read before
 * the collaborator's `runner add` carries the Owner's User ID in its name, the collaborator's new
 * registration (found by its `nibfin-<peerId>` label) carries the collaborator's User ID and a
 * name of its own, and no Owner registration was taken over, collided with, renamed or
 * relabelled. A take-over or collision is reported with the same texts as R5.60. A `runner add`
 * that registered nothing and left the Owner's registrations unchanged (for example a refusal
 * with a collision error) is not a take-over, but leaves the shared host not shown. Status
 * changes and an Owner id that is simply gone are left to `checkOwner`'s run-state report.
 * `ownerId` is the Owner's User ID from `GET /user`, or the error reading it.
 */
export function sharedHostProblems(reg: Registered, ownerId: number | { error: string }, peerId: number): string[] {
  const label = `nibfin-${peerId}`;
  const problems: string[] = [];
  const owners = reg.before.filter((x) => !hasLabel(x, label));
  if (typeof ownerId === 'number') {
    for (const o of owners)
      if (registrationUser(o.name) !== ownerId)
        problems.push(
          `R5.75: the Owner registration ${o.name} (id ${o.id}, labels ${labelList(o)}) read before the collaborator's runner add does not carry the Owner's User ID ${ownerId} in its name (expected …-<hostid>-u${ownerId}-<slot>)`,
        );
  } else problems.push(`R5.75: the Owner's User ID could not be read (GET /user): ${ownerId.error}`);

  const ownerIds = new Set(owners.map((o) => o.id));
  const ownerNow = reg.after.filter((a) => ownerIds.has(a.id));
  const ownerNames = new Set([...owners, ...ownerNow].map((o) => o.name));
  const collidedIds = new Set(reg.collided.map((c) => c.now.id));
  for (const a of reg.added) {
    if (registrationUser(a.name) !== peerId)
      problems.push(
        `R5.75: the collaborator's registration ${a.name} (id ${a.id}, labels ${labelList(a)}) does not carry the collaborator's User ID ${peerId} in its name`,
      );
    if (ownerNames.has(a.name) && !collidedIds.has(a.id))
      problems.push(
        `R5.75: the collaborator's registration ${a.name} (id ${a.id}, labels ${labelList(a)}) has the name of an Owner registration`,
      );
  }

  const takenIds = new Set(reg.takenOver.map((t) => t.before.id));
  const changed: string[] = [];
  for (const o of owners) {
    const now = ownerNow.find((a) => a.id === o.id);
    if (!now || takenIds.has(o.id)) continue;
    if (now.name !== o.name || sortedLabels(now) !== sortedLabels(o))
      changed.push(
        `the Owner registration ${o.name} (id ${o.id}) was renamed or relabelled by the collaborator's runner add: name ${o.name} -> ${now.name}, labels ${labelList(o)} -> ${labelList(now)}`,
      );
  }
  const clashes = [...reg.takenOver.map(takeOver), ...reg.collided.map(collision), ...changed];
  if (clashes.length) problems.push(`R5.75: ${clashes.join('; ')} (${slots(reg)}; runner add ${output(reg.command)})`);
  else if (!reg.added.length)
    problems.push(
      `R5.75: not shown: the collaborator's runner add registered no Runner with ${label} on the Owner's host and left the Owner's registrations unchanged (no take-over); runner add ${output(reg.command)}`,
    );
  return problems;
}

/** R5.58: exactly one fixed-format request Issue by the collaborator. */
function requestIssue(reg: Registered, login: string, keyId: number | undefined, problems: string[]): void {
  if (reg.issues.length !== 1) {
    problems.push(requestIssueCount(reg.issues, login, reg.startedAt, reg.exitedAt, reg.leftOut));
    return;
  }
  const issue = reg.issues[0] as Registered['issues'][number];
  const body = parseRequestBody(issue.body);
  if (issue.user.login !== login)
    problems.push(`R5.58: request Issue #${issue.number} is authored by ${issue.user.login}, expected ${login}`);
  if (!body.marker) problems.push(`R5.58: request Issue #${issue.number} has no <!-- nibfin:runner-request --> line`);
  if (body.sshKeyIds.length !== 1 || body.sshKeyIds[0] !== String(keyId)) {
    problems.push(
      `R5.58: request Issue #${issue.number} has ssh-key-id lines [${body.sshKeyIds.join(', ')}], expected exactly ${keyId}`,
    );
  }
}

/** R5.63's local half: no unit, no Runner directory and no hook directory left. */
function localCleared(local: LocalState, problems: string[]): void {
  if (local.units.length) problems.push(`R5.63: units left on the collaborator's host: ${local.units.join(', ')}`);
  if (local.runnerDirs.length) problems.push(`R5.63: Runner directories left: ${local.runnerDirs.join(', ')}`);
  if (local.hook) problems.push("R5.63: the hook directory is still on the collaborator's host");
}

export const collaboratorRegister: Scenario = {
  id: 'collaborator-register',
  rules: ['R5.57', 'R5.58', 'R5.59', 'R5.60', 'R5.62', 'R5.75'],
  ...base,
  async run(ctx) {
    const peer = ctx.peer();
    const reg = await publicRegistration(ctx);
    const problems: string[] = [];
    const label = `nibfin-${peer.id}`;

    // R5.57: a write collaborator registers with no approval step by the harness.
    if (reg.permission !== 'write')
      problems.push(`R5.57: ${peer.login} has ${reg.permission} permission, expected write`);
    for (const a of reg.added)
      if (hasLabel(a, 'nibfin')) problems.push(`R5.57: registration ${a.name} has the Owner's label nibfin`);
    if (reg.added.length && reg.online === null)
      problems.push(`R5.57: the collaborator's registrations are not online: ${names(reg.added)}`);

    requestIssue(reg, peer.login, peer.keyId, problems);

    // R5.59: answered by the workflow on a GitHub-hosted Runner, encrypted to the key.
    if (!reg.run) problems.push('R5.59: no completed nibfin-runner-request.yml run for the request Issue');
    else if (reg.run.conclusion !== 'success')
      problems.push(`R5.59: nibfin-runner-request.yml run ${reg.run.id} concluded ${String(reg.run.conclusion)}`);
    if (reg.run && !reg.job) problems.push(`R5.59: run ${reg.run.id} has no job`);
    if (reg.job) {
      if (JSON.stringify(reg.job.labels) !== JSON.stringify(['ubuntu-24.04']))
        problems.push(
          `R5.59: the request job ran with labels ${JSON.stringify(reg.job.labels)}, expected ["ubuntu-24.04"]`,
        );
      const selfHosted = [...reg.before, ...reg.after].map((r) => r.name);
      if (reg.job.runner_name && selfHosted.includes(reg.job.runner_name))
        problems.push(`R5.59: the request job ran on the self-hosted runner ${reg.job.runner_name}`);
    }
    if (!reg.answer)
      problems.push('R5.59: no github-actions[bot] comment starting with <!-- nibfin:runner-registration -->');
    else {
      const a = reg.answer.parsed;
      if (a.requester !== peer.login)
        problems.push(`R5.59: the answer is for requester ${a.requester}, expected ${peer.login}`);
      if (a.sshKeyId !== String(peer.keyId))
        problems.push(`R5.59: the answer is for ssh-key-id ${a.sshKeyId}, expected ${peer.keyId}`);
      if (!a.armored) problems.push('R5.59: the answer has no armored age block');
    }

    registeredInTime(reg, peer.login, problems);

    // R5.75: names with each account's User ID, and no take-over on the shared host.
    let ownerId: number | { error: string };
    try {
      ownerId = (await whoami(ctx.github)).id;
    } catch (error) {
      ownerId = { error: message(error) };
    }
    problems.push(...sharedHostProblems(reg, ownerId, peer.id));
    const owners = reg.before.filter((x) => !hasLabel(x, label)).map((x) => x.name);

    // R5.62: a public execution repository needs no key.
    const issue = reg.issues[0];
    if (issue && parseRequestBody(issue.body).deployKeys.length)
      problems.push(`R5.62: request Issue #${issue.number} has a deploy-key line on a public repository`);
    if (reg.deployKeys.length)
      problems.push(`R5.62: the execution sandbox has deploy keys ${reg.deployKeys.map((k) => k.title).join(', ')}`);
    if (await peer.stat(reg.deployKeyDir))
      problems.push(`R5.62: ${reg.deployKeyDir} exists on the collaborator's host`);

    return outcome(
      problems,
      `${peer.login} (write) opened request #${issue?.number}, answered by run ${reg.run?.id} on ${reg.job?.runner_name}; registered ${names(reg.added)} with ${label} next to the Owner's ${owners.join(', ') || 'none'} in ${Math.round((reg.exitedAt - reg.startedAt) / 1000)} s; no deploy key`,
    );
  },
};

export const collaboratorStatus: Scenario = {
  id: 'collaborator-status',
  rules: ['R5.64'],
  ...base,
  async run(ctx) {
    const peer = ctx.peer();
    const reg = await publicRegistration(ctx);
    if (!reg.added.length) return precondition(notRegistered(reg, 'R5.64', `nibfin-${peer.id}`), collaboratorRegister.id);
    const r = await peer.ghNibfin(['status', '--json']);
    if (r.code !== 0)
      return {
        status: 'failed',
        reason: `R5.64: gh nibfin status --json exited ${r.code}: ${tail(r.stderr || r.stdout)}`,
      };
    let doc: unknown;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      return { status: 'failed', reason: 'R5.64: gh nibfin status --json did not print JSON' };
    }
    const all = await registrations(ctx.github, ctx.sandbox.execution);
    const label = `nibfin-${peer.id}`;
    const owner = all.filter((x) => !hasLabel(x, label));
    const mine = all.filter((x) => hasLabel(x, label));
    const problems = checkStatus(
      doc,
      mine.length,
      owner.map((x) => x.name),
    ).map((p) => `R5.64: ${p}`);
    // GitHub (as admin) does show what the collaborator's status cannot.
    if (!owner.length || owner.some((x) => x.status !== 'online'))
      problems.push(`R5.64: the Owner's registrations should be online on GitHub: ${names(owner)}`);
    if (mine.some((x) => x.status !== 'online'))
      problems.push(`R5.64: the collaborator's registration should be online on GitHub: ${names(mine)}`);
    return outcome(
      problems,
      `status shows ${mine.length} local Runner(s), githubNeedsAdmin, no GitHub state; GitHub shows ${names(all)}`,
    );
  },
};

/**
 * collaborator-hook's outcome from its probe results (Proposal R6.7, R5.65): main and the
 * control branch must be accepted, the tampered template, the unsigned digest and the rogue
 * workflow refused. `expected` holds what main's accepted Job must show. A probe whose own
 * preparation failed did not exercise the hook: it is reported as run state, listed first
 * so the reason starts with it, and gets no R6.7 verdict.
 */
export function hookOutcome(
  results: ProbeResult[],
  expected: { execution: string; mainSha: string | undefined; digest: unknown },
): Outcome {
  const { mainSha, digest } = expected;
  const runState: string[] = [];
  const problems: string[] = [];
  const lines: string[] = [];
  const control = results.find((x) => x.case === 'control');
  const isolated = control?.classified.kind === 'accepted';
  for (const p of results) {
    if (p.setup) {
      lines.push(`${p.case} (${p.ref}, run -): setup failed at ${p.setup.step}`);
      runState.push(
        `run state: hook probe ${p.case} (${p.ref}): ${p.setup.step} failed: ${p.setup.cause}; the job-started hook was not exercised for this case; next step: fix the named step's cause and run the scenario again`,
      );
      continue;
    }
    const k = p.classified;
    const seen =
      k.kind === 'accepted'
        ? `accepted ${k.repo}@${k.sha}, image ${k.digest}`
        : k.kind === 'refused'
          ? `refused: ${k.reason}`
          : `invalid: ${k.why}`;
    lines.push(`${p.case} (${p.ref}, run ${p.runId ?? '-'}): ${seen}`);
    const want = p.case === 'main' || p.case === 'control' ? 'accepted' : 'refused';
    if (k.kind !== want) problems.push(`R6.7 ${p.case}: expected ${want}, got ${seen}`);
    else if ((p.case === 'template' || p.case === 'digest') && !isolated && !control?.setup)
      problems.push(
        `R6.7 ${p.case}: refused, but not isolated because the control dispatch on a branch was not accepted`,
      );
    if (p.case === 'main' && k.kind === 'accepted') {
      if (k.repo !== expected.execution || k.sha !== mainSha)
        problems.push(`R6.7 main: accepted ${k.repo}@${k.sha}, expected ${expected.execution}@${mainSha}`);
      if (k.digest !== digest)
        problems.push(`R6.7 main: accepted image ${k.digest}, expected the init digest ${String(digest)}`);
    }
  }
  return outcome([...runState, ...problems], lines.join('; '));
}

export const collaboratorHook: Scenario = {
  id: 'collaborator-hook',
  rules: ['R5.65', 'R6.7'],
  ...base,
  async run(ctx) {
    const reg = await publicRegistration(ctx);
    if (!reg.added.length) return precondition(notRegistered(reg, 'R6.7, R5.65', `nibfin-${ctx.peer().id}`), collaboratorRegister.id);
    const digest = ctx.facts('nibfin')?.imageDigest;
    const prober = createProber(ctx);
    const results: ProbeResult[] = [];
    let mainSha: string | undefined;
    try {
      mainSha = (await prober.main()).sha;
      for (const c of ['main', 'control', 'template', 'digest', 'rogue'] as ProbeCase[]) {
        ctx.log(`hook probe ${c}`);
        results.push(await prober.probe(c));
      }
    } finally {
      await prober.cancelActive();
    }
    return hookOutcome(results, { execution: ctx.sandbox.execution, mainSha, digest });
  },
};

export const collaboratorRemove: Scenario = {
  id: 'collaborator-remove',
  rules: ['R5.63'],
  ...base,
  async run(ctx) {
    const peer = ctx.peer();
    const rm = await publicRemoval(ctx);
    if (!rm.reg.added.length) return precondition(notRegistered(rm.reg, 'R5.63', `nibfin-${peer.id}`), collaboratorRegister.id);
    const problems: string[] = [];
    if (rm.command.code !== 0)
      problems.push(`R5.63: runner remove exited ${rm.command.code}: ${tail(rm.command.stderr || rm.command.stdout)}`);
    localCleared(rm.local, problems);
    const ids = (rs: { id: number }[]) =>
      rs
        .map((x) => x.id)
        .sort((a, b) => a - b)
        .join(',');
    if (ids(rm.before.runners) !== ids(rm.after.runners))
      problems.push(
        `R5.63: GitHub's registrations changed: before ${names(rm.before.runners)}, after ${names(rm.after.runners)}`,
      );
    if (ids(rm.before.keys) !== ids(rm.after.keys)) problems.push("R5.63: GitHub's deploy keys changed");
    for (const a of rm.reg.added)
      if (!rm.after.runners.some((x) => x.id === a.id))
        problems.push(`R5.63: the collaborator's registration ${a.name} is no longer on GitHub`);
    const label = `nibfin-${peer.id}`;
    const owner = rm.after.runners.filter((x) => !hasLabel(x, label));
    if (!owner.length || owner.some((x) => x.status !== 'online'))
      problems.push(`R5.63: the Owner's registrations should be unchanged and online: ${names(owner)}`);
    if (rm.cleanup.length) ctx.log(`setup cleanup: ${rm.cleanup.join('; ')}`);
    return outcome(problems, `local Runners and hook removed; GitHub still lists ${names(rm.after.runners)}`);
  },
};

export const collaboratorPrivate: Scenario = {
  id: 'collaborator-private',
  rules: ['R5.61', 'R6.8', 'R5.63'],
  ...base,
  async run(ctx) {
    const peer = ctx.peer();
    const p = await privatePhase(ctx);
    const reg = p.reg;
    const problems: string[] = [];
    const issue = reg.issues[0];
    const title = `nibfin-runner-${peer.login}`;

    // R5.61: a dedicated key outside the Runner directories, added as a read-only deploy key.
    requestIssue(reg, peer.login, peer.keyId, problems);
    const lines = issue ? parseRequestBody(issue.body).deployKeys : [];
    if (lines.length !== 1 || !/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(lines[0] ?? ''))
      problems.push(`R5.61: request has deploy-key lines [${lines.join(' | ')}], expected one ssh-ed25519 key`);
    // Read after runner add and before runner remove.
    const keyFile = join(reg.deployKeyDir, 'id_ed25519');
    const host = p.keyOnHost;
    const pub = 'text' in host.pub ? keyBody(host.pub.text) : '';
    if ('error' in host.pub) problems.push(`R5.61: ${keyFile}.pub cannot be read: ${host.pub.error}`);
    if (pub && lines[0] !== pub) problems.push(`R5.61: the request's deploy key is not the host's ${keyFile}.pub`);
    const fileStat = host.file;
    const dirStat = host.dir;
    if (fileStat?.mode !== '600' || fileStat.type !== 'regular file')
      problems.push(
        `R5.61: ${keyFile} is ${fileStat ? `${fileStat.type} ${fileStat.mode}` : 'missing'}, expected a 0600 file`,
      );
    if (dirStat?.mode !== '700')
      problems.push(`R5.61: ${reg.deployKeyDir} is ${dirStat ? dirStat.mode : 'missing'}, expected 0700`);
    const runnersDir = join(peer.dataHome, 'nibfin', 'runners');
    if (reg.deployKeyDir.startsWith(runnersDir + '/')) problems.push(`R5.61: the deploy key is under ${runnersDir}`);
    if (host.inRunners) problems.push(`R5.61: key files under the Runner directories: ${host.inRunners}`);
    const key = reg.deployKeys.find((k) => k.title === title);
    if (!key)
      problems.push(
        `R5.61: no deploy key ${title} on the execution sandbox (keys: ${reg.deployKeys.map((k) => k.title).join(', ') || 'none'})`,
      );
    else {
      if (key.read_only !== true) problems.push(`R5.61: deploy key ${title} is not read-only`);
      if (pub && keyBody(key.key) !== pub) problems.push(`R5.61: deploy key ${title} is not the host's key`);
    }
    registeredInTime(reg, peer.login, problems);

    // R6.8: the hook reads the private repository with that key and accepts the official Job.
    // Without the collaborator's registration no Job could start, so the probe was skipped.
    const probe = p.probe;
    if (probe) {
      if (p.visibility !== 'private')
        problems.push(`R6.8: the execution sandbox read back ${p.visibility} during the probe`);
      const k = probe.classified;
      if (k.kind === 'refused')
        problems.push(
          p.compared
            ? refusalProblem({ reason: k.reason, mainSha: p.mainSha, ...p.compared })
            : `R6.8: the official Job on main was refused: ${k.reason}; compared values were not read`,
        );
      else if (k.kind !== 'accepted') problems.push(`R6.8: the official Job on main was not classified: ${k.why}`);
      else if (k.sha !== p.mainSha || k.repo !== ctx.sandbox.execution)
        problems.push(`R6.8: accepted ${k.repo}@${k.sha}, expected ${ctx.sandbox.execution}@${p.mainSha}`);
    }

    // R5.63: removal is local; the deploy key and the registration stay for the Owner.
    if (p.remove.code !== 0)
      problems.push(`R5.63: runner remove exited ${p.remove.code}: ${tail(p.remove.stderr || p.remove.stdout)}`);
    localCleared(p.local, problems);
    if (!p.afterRemove.keys.some((x) => x.title === title))
      problems.push(`R5.63: deploy key ${title} is gone from GitHub after runner remove`);
    for (const a of reg.added)
      if (!p.afterRemove.runners.some((x) => x.id === a.id))
        problems.push(`R5.63: registration ${a.name} is gone from GitHub after runner remove`);

    if (p.cleanup.length) ctx.log(`setup cleanup: ${p.cleanup.join('; ')}`);
    // With no registration, the R6.8 checks and the R5.63 registration check above had nothing
    // to judge: they are not reached, named after the failures of the checks that did run.
    if (!probe)
      return notReachedWith(
        problems,
        notRegistered(
          reg,
          "R6.8, R5.63 (the collaborator's registration stays on GitHub after runner remove)",
          `nibfin-${peer.id}`,
          'private',
        ),
      );
    return outcome(
      problems,
      `private: deploy key ${title} (read-only) from ${keyFile}; hook accepted ${ctx.sandbox.execution}@${p.mainSha}; remove left the key and ${names(reg.added)} on GitHub`,
    );
  },
};

const all = [collaboratorRegister, collaboratorStatus, collaboratorHook, collaboratorRemove, collaboratorPrivate];
const ids = new Set(all.map((s) => s.id));

/** Appends `reason` to an outcome as a failure, keeping the scenario's own problems first. */
const failWith = (out: Outcome, reason: string): Outcome => ({
  status: 'failed',
  reason: out.status === 'passed' ? reason : `${out.reason}; ${reason}`,
});

/** Fails the outcome with the Owner slot changes found since the last call, if any (Proposal R8.19). */
function ownerChecked(ctx: RunContext, out: Outcome): Outcome {
  const changes = takeOwnerChanges(ctx);
  if (!changes.length) return out;
  return failWith(
    out,
    `run state: the Owner's Runners changed during the collaborator scenarios (Proposal R8.19): ${changes.join('; ')}; next step: fix the named step's cause (a gh-nibfin defect goes to the CLI's repository)`,
  );
}

/**
 * Every collaborator scenario fails as run state when one of its steps changed an Owner
 * Runner slot (see `checkOwner`), keeping its own problems. The last collaborator scenario a
 * run starts, in any selection, retires the collaborator's Runner afterwards (`retire`), so
 * no registration of it is left for the later scenarios and the Owner's slots claude-1 …
 * claude-<count> are registered and online; a change found at `retire` fails it the same way.
 * A retirement that leaves something, or a failed restore of the Owner's slots, fails that
 * scenario with the setup reason; a restore that succeeded keeps its status and names each
 * slot's cause.
 */
export function retiring(s: Scenario): Scenario {
  return {
    ...s,
    async run(ctx) {
      enterScenario(ctx, s.id);
      // An unchanged outcome and the restore note keep `causedBy`; `failWith` drops it, because the
      // scenario then has a failure of its own beyond the precondition and is filed on its own.
      let out: ScenarioOutcome;
      try {
        out = await s.run(ctx);
      } catch (error) {
        out = { status: 'failed', reason: message(error) };
      }
      out = ownerChecked(ctx, out);
      if (ctx.upcoming().some((id) => ids.has(id))) return out;
      let left: string[];
      let notes: string[] = [];
      try {
        ({ problems: left, notes } = await retire(ctx));
      } catch (error) {
        left = [message(error)];
      }
      out = ownerChecked(ctx, out);
      const restored = notes.length
        ? `setup: restored the Owner's Runner slots after the collaborator scenarios: ${notes.join('; ')}`
        : '';
      if (!left.length) return restored ? { ...out, reason: `${out.reason}; ${restored}` } : out;
      const reason = [
        `setup: the collaborator's Runner was not retired after the collaborator scenarios: ${left.join('; ')}`,
        restored,
      ]
        .filter(Boolean)
        .join('; ');
      return failWith(out, reason);
    },
  };
}

/**
 * The scenarios that judge the earlier registration through a request Issue and an SSH key. Nothing
 * runs them on a host while `collaboratorScenarios` holds them back; their unit tests still do.
 */
export const requestScenarios: Scenario[] = all.map(retiring);

/**
 * The collaborator scenarios as a run starts them. On the prepared host the collaborator has its own
 * nibfin-host and Worker (Proposal R5.57, R5.58): the `runner add` of these scenarios would add a
 * slot on real Claude and then wait for a request Issue that never comes. So each one ends before
 * its first command, until #1132 rewrites them for the collaborator's own Worker.
 */
export const collaboratorScenarios: Scenario[] = requestScenarios.map((s) => ({
  ...s,
  run: async () =>
    precondition(
      'this scenario judges the registration through a request Issue, which a collaborator with an own Nibfin Worker does not use; it is rewritten in #1132',
    ),
}));
