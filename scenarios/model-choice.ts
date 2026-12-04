import type { KitFor } from './lib/kit.ts';
import type { Outcome, Scenario } from '../src/types.ts';
import { markerOf } from './lib/analysis.ts';
import { SHAPE_MARKER } from './lib/marks.ts';
import { Checks, excerpt } from './lib/checks.ts';
import { OVERRIDE_MARKER, OVERRIDE_TEXT, PROBE_FILE, json } from './lib/files.ts';
import { clearLibraryVariables, close, comments, labels, prepareFixture, quiesceSandbox } from './lib/fixture.ts';
import type { Comment } from './lib/fixture.ts';
import { message } from './lib/kit.ts';
import { first, parseProbe } from './lib/probe.ts';
import { runnerCount } from './lib/github.ts';
import { changeHostSettings, requireProvider, withModel, withProviderSlots, withRestoredSettings } from './lib/runner-env.ts';
import { runFirstJob } from './lib/single.ts';
import type { FirstJob } from './lib/single.ts';
import { DEADLINE } from './lib/waits.ts';

/**
 * The first agent session a Job's host log names, from Core's line
 * `[agent] session started: <session id> (<model>)`; `model` is missing when that line has none.
 * Core prints it before any text of the agent, so only the first such line counts: a later one can
 * be the agent's own text, which Core prints with the same prefix.
 */
export function firstSession(log: string): { model?: string } | undefined {
  for (const line of log.split(/\r?\n/)) {
    const m = /^\[agent\] session started: (?:\(no id\)|\S+)(?: \((.+)\))?$/.exec(line);
    if (m) return m[1] === undefined ? {} : { model: m[1] };
  }
  return undefined;
}

/** What a Job's log says about its model: the model, or why there is none. */
function modelOf(job: FirstJob, secrets: string[]): { session: boolean; model?: string; detail: string } {
  if (!job.log) return { session: false, detail: `the Job log could not be read: ${job.logError ?? 'no reason given'}` };
  const session = firstSession(job.log.text);
  if (!session) return { session: false, detail: 'the Job log has no session line' };
  const { model } = session;
  return { session: true, model, detail: model === undefined ? 'the session line names no model' : excerpt(model, 120, secrets) };
}

/**
 * Judges Proposal R7.6 from the comments as read when `shaped` was observed: the probe's
 * first_instruction_line in the Nibfin Shape comment (marker `<!-- nibfin:shape… -->`),
 * or, without one, in the latest comment with an e2e-probe block, saying so. A failure
 * names the comment read and which case happened; only a bounded, redacted excerpt of the
 * line or of the key names is quoted.
 */
export function shapeProbeLine(cs: Comment[], secrets: string[]): { ok: boolean; detail: string } {
  const shapeAt = cs.findLastIndex((x) => SHAPE_MARKER.test(markerOf(x.body) ?? ''));
  let at = shapeAt;
  let source = 'the Shape comment';
  if (shapeAt < 0) {
    at = cs.findLastIndex((x) => parseProbe(x.body) !== undefined);
    if (at < 0)
      return { ok: false, detail: `no Shape comment and no comment with an e2e-probe block (${cs.length} comments)` };
    source = `no Shape comment; fallback: comment #${at + 1} of ${cs.length}, the latest with an e2e-probe block`;
  }
  const probe = parseProbe(cs[at]?.body ?? '');
  if (!probe) return { ok: false, detail: 'the Shape comment has no e2e-probe block' };
  const line = first(probe, 'first_instruction_line');
  if (line === undefined)
    return {
      ok: false,
      detail: `the e2e-probe block in ${source} has no first_instruction_line; its keys: ${excerpt([...probe.keys()].join(', ') || 'none', 200, secrets)}`,
    };
  if (line.trim() === OVERRIDE_MARKER)
    return { ok: true, detail: `${source}: first_instruction_line is the override marker` };
  return { ok: false, detail: `first_instruction_line in ${source} is "${excerpt(line, 120, secrets)}"` };
}

/**
 * Proposal R6.26, R6.27, R6.28, R7.2 (absent), R7.6 (override). nibfin-host has one model per
 * provider for all its slots, so the two models are compared by two Jobs one after the other: the
 * first with a model in the Runner's provider setting, the second without one. Both sandboxes have
 * a Repository variable naming a third model, which must choose nothing.
 */
export function modelChoice(kitFor: KitFor): Scenario {
  return {
    id: 'model-choice',
    rules: ['R6.26', 'R6.27', 'R6.28', 'R7.2', 'R7.6'],
    platforms: ['linux'],
    requires: ['nibfin'],
    // A real-AI smoke scenario (Proposal R8.27): the model comes from the line Core logs when the
    // CLI session starts, and the override check from the line the agent run probes.
    realAi: true,
    async run(ctx) {
      const kit = kitFor(ctx);
      const { execution, peer } = kit.sandbox;
      const opened: [string, number][] = [];
      const c = new Checks(kit.secrets());
      const count = runnerCount(kit.facts);
      const run = (repo: string) =>
        runFirstJob(kit, repo, {
          title: 'e2e model choice: add double(n)',
          file: `model-choice-${repo.split('/')[1]}`,
          deadlineMs: DEADLINE.shape,
          stage: 'Shape',
          pauseWhenShaped: true,
          onOpen: (n) => opened.push([repo, n]),
        });
      const compare = async (): Promise<Outcome> => {
        // Both Jobs run on real Claude (Proposal R8.27), the first with the Runner's own model.
        await changeHostSettings(kit, (s) => withModel(withProviderSlots(s, 'claude', count), 'claude', 'sonnet'), count);
        await requireProvider(kit, 'claude', count);
        const ex = await run(execution);
        // A stage that started before `pause` landed could otherwise keep a slot busy.
        await quiesceSandbox(kit, execution);
        await changeHostSettings(kit, (s) => withModel(s, 'claude', undefined), count);
        await requireProvider(kit, 'claude', count);
        const pe = await run(peer);

        const withSetting = modelOf(ex, kit.secrets());
        const without = modelOf(pe, kit.secrets());
        c.hold(
          'R6.26',
          "with the model sonnet in the Runner's provider setting and nibfin-host restarted, the Job ran a Sonnet model",
          /sonnet/i.test(withSetting.model ?? ''),
          withSetting.detail,
        );
        c.hold(
          'R6.27',
          "without a model in the Runner's provider setting and the Repository, the Job ran the Claude default, Opus",
          /opus/i.test(without.model ?? ''),
          without.detail,
        );
        c.hold(
          'R6.28',
          'the Repository variable NIBFIN_MODEL=haiku chose no model',
          [withSetting, without].every(({ model }) => model !== undefined && !/haiku/i.test(model)),
          `${withSetting.detail}, ${without.detail}`,
        );

        // R7.6 reads the comments as they were when shaped was observed; later comments do not count.
        let atShaped = ex.shaped?.comments;
        let readNow = '';
        if (!atShaped) {
          readNow = `comments at shaped unreadable (${ex.shaped?.commentsError ?? 'not captured'}); read now: `;
          atShaped = await comments(kit, execution, ex.issue);
        }
        const r76 = shapeProbeLine(atShaped, kit.secrets());
        c.hold('R7.6', 'override replaces the built-in Shape text entirely', r76.ok, readNow + r76.detail);
        // R7.2 uses the shaped the wait saw; Deliver may lawfully remove it later (Proposal R4.10, R3.39).
        const seen = pe.shaped?.labels ?? [];
        const now = await labels(kit, peer, pe.issue).then(
          (l) => l.join(', ') || 'none',
          (error: unknown) => `unreadable: ${message(error)}`,
        );
        const seenText = seen.join(', ') || 'none';
        c.hold(
          'R7.2',
          'without .nibfin.json the Job ran its agent with the defaults',
          without.session && seen.includes('shaped'),
          `${without.session ? 'the Job log has a session line' : without.detail}; labels when shaped was observed: ${seenText}${now === seenText ? '' : `; labels now: ${now}`}`,
        );
        const outcome = c.outcome();
        try {
          await quiesceSandbox(kit, peer);
        } catch (error) {
          throw outcome.status === 'failed' ? new Error(`${outcome.reason}; ${message(error)}`, { cause: error }) : error;
        }
        return outcome;
      };
      const body = async (): Promise<Outcome> => {
        await prepareFixture(kit, execution, {
          files: [
            {
              path: '.nibfin.json',
              content: json({ skills: { shape: { mode: 'override', path: '.nibfin/skills/shape-override.md' } } }),
            },
            { path: '.nibfin/skills/shape-override.md', content: OVERRIDE_TEXT },
            PROBE_FILE,
          ],
          variables: { NIBFIN_MODEL: 'haiku' },
        });
        await prepareFixture(kit, peer, { files: [], variables: { NIBFIN_MODEL: 'haiku' } });
        return withRestoredSettings(kit, async () => {
          try {
            return await compare();
          } finally {
            // Closed before the settings are restored, so no further stage of them starts after it.
            for (const [repo, n] of opened) await close(kit, repo, n).catch(() => {});
          }
        });
      };
      const outcome = await body().catch((error: unknown): Outcome => ({ status: 'failed', reason: message(error) }));
      // Whatever happened, neither sandbox keeps the variable; a failed removal fails the scenario.
      const left: string[] = [];
      for (const repo of [execution, peer])
        await clearLibraryVariables(kit, repo).catch((error: unknown) =>
          left.push(`removing the library variables failed: ${message(error)}`),
        );
      if (!left.length) return outcome;
      return { status: 'failed', reason: [...(outcome.status === 'failed' ? [outcome.reason] : []), ...left].join('; ') };
    },
  };
}
