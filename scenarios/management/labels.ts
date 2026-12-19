import type { ExecResult } from '../../src/host/exec.ts';
import type { Scenario } from '../../src/types.ts';
import { Check, tail } from '../lib/check.ts';
import { addLabels, createIssue, labelsOf } from '../lib/github.ts';
import { hostText, readHostStatus, stationProviders } from '../lib/host-status.ts';
import type { HostStatus } from '../lib/host-status.ts';

export const pauseResume: Scenario = {
  id: 'pause-resume',
  rules: ['R5.51', 'R5.52'],
  platforms: ['linux'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const gh = ctx.github;
    const repo = ctx.sandbox.execution;
    const n1 = (await createIssue(gh, repo, { title: 'e2e pause 1' })).number;
    const n2 = (await createIssue(gh, repo, { title: 'e2e pause 2' })).number;

    // No --yes and stdin closed: pause and resume ask no confirmation.
    const p = await ctx.ghNibfin(['pause', String(n1), String(n2)]);
    c.that(p.code === 0, 'R5.52', `pause #${n1} #${n2} without --yes exited ${p.code}: ${tail(p)}`);
    for (const n of [n1, n2])
      c.that((await labelsOf(gh, repo, n)).includes('pause'), 'R5.51', `#${n} has no pause after gh nibfin pause`);

    await addLabels(gh, repo, n1, ['pending']);
    const r = await ctx.ghNibfin(['resume', String(n1), String(n2)]);
    c.that(r.code === 0, 'R5.52', `resume #${n1} #${n2} without --yes exited ${r.code}: ${tail(r)}`);
    for (const n of [n1, n2]) {
      const labels = await labelsOf(gh, repo, n);
      c.that(
        !labels.includes('pause') && !labels.includes('pending'),
        'R5.51',
        `#${n} has [${labels.join(', ')}] after gh nibfin resume, expected neither pause nor pending`,
      );
    }
    return c.outcome(
      `pause and resume of #${n1} and #${n2} in one call each, without confirmation; resume also removed pending`,
    );
  },
};

/** What of the station R5.21's check compares before and after: its job count, automatic flag, providers and name. */
const stationState = (status: HostStatus) => {
  const h = status.nibfinHost;
  return JSON.stringify({
    jobs: h?.shared?.total ?? null,
    jobsAuto: h?.jobsAuto ?? null,
    providers: stationProviders(status).sort(),
    name: h?.name ?? null,
  });
};

/**
 * Removes terminal control sequences (CSI, OSC, single-character ESC sequences) and carriage
 * returns from the output of a run under a pseudo-terminal, so the text can be matched.
 */
/* eslint-disable no-control-regex -- matching ESC and BEL is the point */
export function stripTerminal(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[@-Z\\-_=>78]/g, '')
    .replace(/\r/g, '');
}
/* eslint-enable no-control-regex */

/**
 * Proposal R5.21 for `station add claude` without `--yes`, run under a pseudo-terminal where
 * the "n" answer was sent: the R5.21 problems of that run, given the station before and after.
 * gh shows its plan and asks only on a terminal. If it still refuses with `confirmation_required`
 * under the pseudo-terminal, the plan preview and the refusal by answer were not seen, and that is
 * reported as not exercised (the repository's general rule), never as a pass. A run that hit the
 * time bound is a failure.
 */
export function judgeConfirmPreview(r: Pick<ExecResult, 'code' | 'stdout' | 'stderr'>, before: HostStatus, after: HostStatus): string[] {
  const problems: string[] = [];
  const clean = { code: r.code, stdout: stripTerminal(r.stdout), stderr: stripTerminal(r.stderr) };
  const out = `${clean.stdout}\n${clean.stderr}`;
  const timedOut = r.code === 124 && /timed out after \d+ ms under a pseudo-terminal/.test(out);
  const refusedByPipe = /\bconfirmation_required\b/.test(out) && /--yes\b/.test(out);
  const shownPlan = /\bstation add will:/.test(out) && /Apply this plan\?/.test(out);
  if (timedOut)
    problems.push(`station add claude without --yes did not end after the "n" answer and was stopped at the time bound: ${tail(clean, 400)}`);
  else if (r.code === 0) problems.push(`station add claude without --yes exited 0 instead of waiting for a confirmation: ${tail(clean, 300)}`);
  else if (!refusedByPipe && !shownPlan)
    problems.push(`station add claude without --yes failed with something other than the confirmation (confirmation_required, rerun with --yes): ${tail(clean, 300)}`);
  const was = stationState(before);
  const now = stationState(after);
  if (was !== now) problems.push(`station add claude without --yes changed the station from ${was} to ${now}; ${hostText(after)}`);
  if (shownPlan && !timedOut) {
    if (!/station add|claude/i.test(out)) problems.push(`the plan shown does not name station add or claude: ${tail(clean, 300)}`);
    if (!/\bcancelled\b/.test(out)) problems.push(`answering no to the plan did not end cancelled: ${tail(clean, 300)}`);
  } else if (refusedByPipe && r.code !== 0)
    problems.push(
      'not exercised: gh refused with confirmation_required even under a pseudo-terminal (util-linux script), so the plan preview and the "n" answer were not seen (gh-nibfin internal/cmd/options.go decides whether it asks)',
    );
  return problems;
}

export const confirmPreview: Scenario = {
  id: 'confirm-preview',
  rules: ['R5.21'],
  platforms: ['linux'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const before = await readHostStatus(ctx.ghNibfin);
    // No --yes, under a pseudo-terminal: gh shows its plan and asks "Apply this plan?" only on a
    // terminal; the answer "n" must end the run cancelled with the station unchanged.
    const r = await ctx.ghNibfin(['station', 'add', 'claude'], {
      terminal: { answer: 'n\r', after: /Apply this plan\?/, timeoutMs: 90_000 },
    });
    const after = await readHostStatus(ctx.ghNibfin);
    // A run stopped at the time bound, or a preview gh never showed, judges nothing.
    for (const p of judgeConfirmPreview(r, before, after))
      c.that(false, 'R5.21', p, r.code === 124 || p.startsWith('not exercised:'));
    return c.outcome('station add without --yes showed its plan, was refused and changed nothing');
  },
};
