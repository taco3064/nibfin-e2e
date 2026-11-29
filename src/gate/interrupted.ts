import { E2E_REPO } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import { LEG_PLATFORMS, parsePlan } from '../plan-file.ts';
import type { LegPlatform } from '../plan-file.ts';
import { select } from '../select.ts';
import { isExcluded } from '../types.ts';
import type { RuleId } from '../types.ts';
import type { Decision } from './decisions.ts';
import { validateResult } from './report.ts';
import type { Registry, UsableResult } from './report.ts';
import type { InterruptedRun } from './retest.ts';
import { readZipEntry } from './zip.ts';

/** A scenario an interrupted retest left unfinished on one platform. */
export interface Owed {
  /** Its declared rules that the owing runs had selected (and the map still holds). */
  rules: Set<RuleId>;
  /** The latest interrupted run that left it unfinished. */
  by: string;
}

/** What interrupted retests leave for the next round, per leg platform (Proposal R8.28). */
export interface Resume {
  /** The interrupted runs whose artifacts were used, oldest first. */
  runs: string[];
  /** Scenario id to what is still owed for it. */
  owed: Record<LegPlatform, Map<string, Owed>>;
  /** Scenario id to the latest interrupted run that finished it (passed or failed). */
  finishedBy: Record<LegPlatform, Map<string, string>>;
}

export type Walk =
  | {
    /** The start of the delivery window: the newest used run's queue time, otherwise the given start. */
    since: string | null;
    /** Null when no interrupted run had made a plan: then nothing changes. */
    resume: Resume | null;
    decisions: Decision[];
  }
  | { fallback: { run: string; cause: string } };

interface Artifact {
  id?: number;
  name?: string;
  expired?: boolean;
}

interface Job {
  name?: string;
  status?: string;
  runner_name?: string | null;
}

/** Why the walk cannot use an interrupted run; the caller then plans as if there were none. */
class Unusable extends Error {}

/** A retest leg's job: `run`, or a matrix job such as `run (windows-2025)`. */
const isLegJob = (job: Job) => job.name === 'run' || (typeof job.name === 'string' && job.name.startsWith('run ('));

async function readArtifact(gh: GitHub, artifact: Artifact, file: string): Promise<string> {
  try {
    const { bytes } = await gh.downloadBytes(`/repos/${E2E_REPO}/actions/artifacts/${artifact.id}/zip`);
    return new TextDecoder('utf-8', { fatal: true }).decode(readZipEntry(bytes, file));
  } catch (error) {
    throw new Unusable(`cannot read artifact ${artifact.name}: ${(error as Error).message}`);
  }
}

/**
 * Folds the interrupted retest runs (oldest first) into what the next round still owes and what
 * they finished, from each run's own `plan` and `result-<os>` artifacts (Proposal R8.28). A run
 * with neither artifact ran nothing and is skipped. Every artifact is untrusted: the plan is
 * parsed like the harness parses it, each result passes `validateResult`, and an owed scenario
 * keeps only its declared rules that its run had selected and the map still holds, so an artifact
 * can never widen the selection. A leg without a result owes its whole selection, but only once
 * every leg job has completed. Anything unreadable, invalid, expired, ambiguous or still running
 * gives a fallback naming the run and the cause; it never waits for artifacts.
 */
export async function walkInterrupted(
  gh: GitHub,
  runs: InterruptedRun[],
  start: string | null,
  registry: Registry,
): Promise<Walk> {
  const owed = { windows: new Map(), linux: new Map() } as Resume['owed'];
  const finishedBy = { windows: new Map(), linux: new Map() } as Resume['finishedBy'];
  const used: string[] = [];
  const decisions: Decision[] = [];
  const scenarios = new Map(registry.scenarios.map((s) => [s.id, s]));
  const mapRules = new Set(registry.entries.filter((e) => !isExcluded(e)).map((e) => e.id));
  let since = start;

  for (const run of runs) {
    const subject = `interrupted retest ${run.url}`;
    try {
      let artifacts: Artifact[];
      try {
        artifacts = await gh.list<Artifact>(`/repos/${E2E_REPO}/actions/runs/${run.id}/artifacts`, 'artifacts');
      } catch (error) {
        throw new Unusable(`cannot list its artifacts: ${(error as Error).message}`);
      }
      const plans = artifacts.filter((a) => a.name === 'plan');
      const results = artifacts.filter((a) => typeof a.name === 'string' && a.name.startsWith('result-'));
      const expired = [...plans, ...results].find((a) => a.expired === true);
      if (expired) throw new Unusable(`artifact ${expired.name} has expired`);
      if (!plans.length && !results.length) {
        decisions.push({
          subject,
          decision: 'skipped',
          reason: 'it ran nothing: it left no plan and no result artifact',
        });
        continue;
      }
      if (plans.length !== 1) throw new Unusable(plans.length ? 'it has more than one plan artifact' : 'it has a result artifact but no plan artifact');
      const [planArtifact] = plans as [Artifact];

      let raw: unknown;
      const planText = await readArtifact(gh, planArtifact, 'plan.json');
      try {
        raw = JSON.parse(planText);
      } catch (error) {
        throw new Unusable(`its plan is not JSON: ${(error as Error).message}`);
      }
      const plan = parsePlan(raw);
      if ('error' in plan) throw new Unusable(`its plan is invalid: ${plan.error}`);
      if (plan.selection.all) throw new Unusable('its plan selects every rule, which a retest never does');
      const planRules = new Set(plan.selection.rules);

      const byPlatform = new Map<LegPlatform, UsableResult>();
      for (const artifact of results) {
        const result = validateResult(String(artifact.name), await readArtifact(gh, artifact, 'result.json'), registry);
        if ('error' in result) throw new Unusable(`its ${artifact.name} is invalid: ${result.error}`);
        const platform = result.platform as LegPlatform;
        if (!(LEG_PLATFORMS as readonly string[]).includes(result.platform))
          throw new Unusable(`its ${artifact.name} is for ${result.platform}, where no retest leg runs`);
        if (byPlatform.has(platform)) throw new Unusable(`it has more than one result for ${platform}`);
        byPlatform.set(platform, result);
      }

      const owe = (platform: LegPlatform, id: string) => {
        const scenario = scenarios.get(id);
        const rules = (scenario?.rules ?? []).filter((r) => planRules.has(r) && mapRules.has(r));
        if (!scenario || !rules.length) {
          decisions.push({
            subject: `${id} (${platform})`,
            decision: 'dropped',
            reason: `left unfinished by interrupted run ${run.url}, but ${scenario ? 'none of the rules that run selected for it is in coverage-map.json any more' : 'it is no longer in the registry'}`,
          });
          return;
        }
        const prior = owed[platform].get(id);
        owed[platform].set(id, { rules: new Set([...(prior?.rules ?? []), ...rules]), by: run.url });
        finishedBy[platform].delete(id);
      };

      let jobs: Job[] | undefined;
      let unfinished = 0;
      let finished = 0;
      for (const platform of LEG_PLATFORMS) {
        const result = byPlatform.get(platform);
        if (result) {
          const owing = [
            ...(result.interrupted?.notRun.scenarios ?? []),
            ...result.scenarios.filter((s) => s.status === 'waiting').map((s) => s.id),
          ];
          for (const id of owing) owe(platform, id);
          unfinished += owing.length;
          for (const s of result.scenarios) {
            if (s.status !== 'passed' && s.status !== 'failed') continue;
            owed[platform].delete(s.id);
            finishedBy[platform].set(s.id, run.url);
            finished++;
          }
          continue;
        }
        const selection =
          plan.scenarios?.[platform] ??
          select(registry.entries, registry.scenarios, { all: false, rules: [...planRules], sections: [] })
            .selected.scenarios.filter((s) => s.platforms.includes(platform))
            .map((s) => s.id);
        if (!selection.length) continue;
        // A leg without a result may still be running (and about to upload it): only when every leg job is done is it final.
        if (!jobs) {
          try {
            jobs = await gh.list<Job>(`/repos/${E2E_REPO}/actions/runs/${run.id}/jobs?filter=latest`, 'jobs');
          } catch (error) {
            throw new Unusable(`cannot list its jobs: ${(error as Error).message}`);
          }
        }
        const runners = new Set([...byPlatform.values()].map((r) => r.runner).filter((r) => r !== null));
        const legs = jobs.filter((j) => isLegJob(j) && !(typeof j.runner_name === 'string' && runners.has(j.runner_name)));
        if (!legs.length) throw new Unusable(`it has no result for ${platform} and no leg job to tell whether one is coming`);
        if (legs.some((j) => j.status !== 'completed')) throw new Unusable(`it has no result for ${platform} yet and a leg was still running`);
        for (const id of selection) owe(platform, id);
        unfinished += selection.length;
      }
      used.push(run.url);
      since = run.queued;
      decisions.push({
        subject,
        decision: 'used',
        reason: `read its plan and ${byPlatform.size} result${byPlatform.size === 1 ? '' : 's'}: ${unfinished} scenario run${unfinished === 1 ? '' : 's'} left unfinished, ${finished} finished`,
      });
    } catch (error) {
      // Any failure falls back to planning without the interrupted runs, which reruns more, never less.
      const cause = error instanceof Unusable ? error.message : `cannot use it: ${(error as Error).message}`;
      return { fallback: { run: run.url, cause } };
    }
  }
  return { since, resume: used.length ? { runs: used, owed, finishedBy } : null, decisions };
}
