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
 * Proposal R5.21 for `station add claude` without `--yes`: the R5.21 problems of that run, given
 * the station before and after. gh asks and shows its plan only on a terminal; through a pipe it
 * refuses with `confirmation_required` and shows no plan, which is the run this scenario makes. The
 * plan preview and the refusal by answer then cannot be seen, and that is reported as not
 * exercised (the repository's general rule), never as a pass.
 */
export function judgeConfirmPreview(r: Pick<ExecResult, 'code' | 'stdout' | 'stderr'>, before: HostStatus, after: HostStatus): string[] {
  const problems: string[] = [];
  const out = `${r.stdout}\n${r.stderr}`;
  const refusedByPipe = /\bconfirmation_required\b/.test(out) && /--yes\b/.test(out);
  const shownPlan = /\bstation add will:/.test(out) && /Apply this plan\?/.test(out);
  if (r.code === 0) problems.push(`station add claude without --yes exited 0 instead of waiting for a confirmation: ${tail(r, 300)}`);
  else if (!refusedByPipe && !shownPlan)
    problems.push(`station add claude without --yes failed with something other than the confirmation (confirmation_required, rerun with --yes): ${tail(r, 300)}`);
  const was = stationState(before);
  const now = stationState(after);
  if (was !== now) problems.push(`station add claude without --yes changed the station from ${was} to ${now}; ${hostText(after)}`);
  if (shownPlan) {
    if (!/station add|claude/i.test(out)) problems.push(`the plan shown does not name station add or claude: ${tail(r, 300)}`);
    if (!/\bcancelled\b/.test(out)) problems.push(`answering no to the plan did not end cancelled: ${tail(r, 300)}`);
  } else if (refusedByPipe && r.code !== 0)
    problems.push(
      'not exercised: the plan preview and the "n" answer need a terminal; without one gh refuses with confirmation_required and shows no plan (gh-nibfin cmd/options.go), and the harness has no terminal driver',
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
    // No --yes and stdin closed: gh asks nothing without a terminal, so no answer is sent.
    const r = await ctx.ghNibfin(['station', 'add', 'claude']);
    const after = await readHostStatus(ctx.ghNibfin);
    for (const p of judgeConfirmPreview(r, before, after)) c.fail('R5.21', p);
    return c.outcome('station add without --yes showed its plan, was refused and changed nothing');
  },
};
