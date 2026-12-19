import type { KitFor } from './lib/kit.ts';
import type { Outcome, RuleId, Scenario } from '../src/types.ts';
import { markerOf } from './lib/analysis.ts';
import { SHAPE_MARKER } from './lib/marks.ts';
import { Checks, excerpt } from './lib/checks.ts';
import { OVERRIDE_MARKER, OVERRIDE_TEXT, PROBE_FILE, SETTINGS_FILE, json } from './lib/files.ts';
import { clearLibraryVariables, close, comments, labels, prepareFixture, quiesceSandbox } from './lib/fixture.ts';
import type { Comment, FixtureState } from './lib/fixture.ts';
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

/** The model the Repository variable NIBFIN_MODEL names in both sandboxes; it must choose nothing (Proposal R6.28). */
const VARIABLE = 'haiku';
/** Core's default model for Claude (Proposal R6.27). */
const DEFAULT = 'opus';

/** One Shape Job, the model each source names for it, and the model family it must run. */
interface Situation {
  name: string;
  /** Names the Job's saved log. */
  key: string;
  sandbox: 'execution' | 'peer';
  /** The model in the station's provider setting (NIBFIN_MODEL), when set. */
  runner?: string;
  /** The `models` block of the fixture's `.nibfin/settings.json`; without one the fixture has no such file. */
  models?: Partial<Record<'claude', Record<string, string>>>;
  expected: string;
  /** The rules the model decides, each with what it says here. */
  holds: [RuleId, string][];
}

/**
 * The expected model of each situation differs from what every other source names. Those without a
 * Runner model come first, so no earlier setting of this scenario can explain the Sonnet of the first.
 */
const REPOSITORY: Situation = {
  name: 'Repository model used',
  key: 'repository',
  sandbox: 'execution',
  models: { claude: { shape: 'sonnet' } },
  expected: 'sonnet',
  holds: [['R7.11', "without a model in the station's provider setting, the Shape ran the model of models.claude.shape, Sonnet"]],
};
const OTHER_ITEMS: Situation = {
  name: 'default otherwise',
  key: 'default',
  sandbox: 'execution',
  models: { claude: { deliver: 'sonnet' } },
  expected: DEFAULT,
  holds: [
    ['R7.11', 'the model of another claude item was not used for the Shape on Claude, which ran Opus'],
    ['R6.27', 'with models naming none for the Shape on Claude, the Shape ran the Claude default, Opus'],
  ],
};
const NO_FILE: Situation = {
  name: 'no .nibfin/settings.json',
  key: 'no-file',
  sandbox: 'peer',
  expected: DEFAULT,
  holds: [['R6.27', "without a model in the station's provider setting and the Repository, the Shape ran the Claude default, Opus"]],
};
const RUNNER: Situation = {
  name: 'Runner wins',
  key: 'runner',
  sandbox: 'execution',
  runner: 'sonnet',
  models: { claude: { shape: 'opus' } },
  expected: 'sonnet',
  holds: [['R6.26', "the model in the station's provider setting, Sonnet, went before the one of models.claude.shape"]],
};

/** What each source of a model names in a situation, for the failure text (Proposal R1.14). */
const sourcesOf = (s: Situation) =>
  [
    `the station's NIBFIN_MODEL ${s.runner ?? 'not set'}`,
    s.models ? `.nibfin/settings.json models ${JSON.stringify(s.models)}` : 'no .nibfin/settings.json',
    `Repository variable ${VARIABLE}`,
    `Core's default ${DEFAULT}`,
  ].join(', ');

/** The fixture of a situation; one with a `models` block also replaces the Shape text, which keeps the Shape short. */
const fixtureOf = (s: Situation): FixtureState => ({
  files: s.models
    ? [
        {
          path: SETTINGS_FILE,
          content: json({ skills: { shape: { mode: 'override', path: '.nibfin/skills/shape-override.md' } }, models: s.models }),
        },
        { path: '.nibfin/skills/shape-override.md', content: OVERRIDE_TEXT },
        PROBE_FILE,
      ]
    : [],
  variables: { NIBFIN_MODEL: VARIABLE },
});

/**
 * Proposal R6.26, R6.27, R6.28, R7.2 (absent), R7.6 (override), R7.11. nibfin-host has one model per
 * provider for all its slots, so the situations run one after the other: first those without a model
 * in the station's provider setting, then the one with it. Both sandboxes have a Repository variable
 * naming a model no situation expects.
 *
 * Both sandboxes are prepared before the slots switch to `claude`, which only waits for idle slots
 * and ends nothing itself: an Issue an earlier scenario left open, or a stage of it still running,
 * ends while the slots are on `scripted` and never runs on real Claude (Proposal R8.27).
 */
export function modelChoice(kitFor: KitFor): Scenario {
  return {
    id: 'model-choice',
    rules: ['R6.26', 'R6.27', 'R6.28', 'R7.2', 'R7.6', 'R7.11'],
    platforms: ['linux'],
    requires: ['nibfin'],
    // A real-AI smoke scenario (Proposal R8.27): the model comes from the line Core logs when the
    // CLI session starts, and the override check from the line the agent run probes.
    realAi: true,
    // Four real Shape Jobs, one after the other.
    limitMs: 120 * 60_000,
    async run(ctx) {
      const kit = kitFor(ctx);
      const { execution, peer } = kit.sandbox;
      const opened: [string, number][] = [];
      const c = new Checks(kit.secrets());
      const count = runnerCount(kit.facts);
      const reads: { ok: boolean; named: boolean; text: string }[] = [];

      /**
       * Prepares and runs one situation, judges its model and then whatever `judge` adds, and ends
       * its work, so no later stage keeps a slot busy. A step that throws ends the scenario; its
       * error keeps the checks that had already failed.
       */
      const runSituation = async (
        s: Situation,
        prepare: () => Promise<unknown>,
        judge?: (job: FirstJob, read: ReturnType<typeof modelOf>) => Promise<void>,
      ): Promise<void> => {
        const repo = kit.sandbox[s.sandbox];
        try {
          await prepare();
          const job = await runFirstJob(kit, repo, {
            title: 'e2e model choice: add double(n)',
            file: `model-choice-${s.key}`,
            deadlineMs: DEADLINE.shape,
            stage: 'Shape',
            pauseWhenShaped: true,
            onOpen: (n) => opened.push([repo, n]),
          });
          const read = modelOf(job, kit.secrets());
          const model = read.model?.toLowerCase();
          const text = `${read.detail}, sources: ${sourcesOf(s)}`;
          // Without a model read from the Job log, which model the Job ran on was not judged.
          for (const [rule, what] of s.holds)
            c.hold(rule, `${s.name}: ${what}`, model?.includes(s.expected) ?? false, text, model === undefined);
          reads.push({
            ok: model !== undefined && !model.includes(VARIABLE),
            named: model !== undefined,
            text: `${s.name}: ${text}`,
          });
          await judge?.(job, read);
          await quiesceSandbox(kit, repo);
        } catch (error) {
          throw new Error([...c.failed, `${s.name} (${sourcesOf(s)}): ${message(error)}`].join('; '), { cause: error });
        }
      };

      /** R7.6 reads the comments as they were when shaped was observed; later comments do not count. */
      const judgeOverride = async (job: FirstJob): Promise<void> => {
        let atShaped = job.shaped?.comments;
        let readNow = '';
        if (!atShaped) {
          readNow = `comments at shaped unreadable (${job.shaped?.commentsError ?? 'not captured'}); read now: `;
          atShaped = await comments(kit, execution, job.issue);
        }
        const r76 = shapeProbeLine(atShaped, kit.secrets());
        c.hold('R7.6', 'override replaces the built-in Shape text entirely', r76.ok, readNow + r76.detail, readNow !== '');
      };

      /** R7.2 uses the shaped the wait saw; Deliver may lawfully remove it later (Proposal R4.10, R3.39). */
      const judgeNoFile = async (job: FirstJob, read: ReturnType<typeof modelOf>): Promise<void> => {
        const seen = job.shaped?.labels ?? [];
        const now = await labels(kit, peer, job.issue).then(
          (l) => l.join(', ') || 'none',
          (error: unknown) => `unreadable: ${message(error)}`,
        );
        const seenText = seen.join(', ') || 'none';
        c.hold(
          'R7.2',
          'without .nibfin/settings.json the Job ran its agent with the defaults',
          read.session && seen.includes('shaped'),
          `${read.session ? 'the Job log has a session line' : read.detail}; labels when shaped was observed: ${seenText}${now === seenText ? '' : `; labels now: ${now}`}`,
          job.log === undefined || job.shaped === undefined,
        );
      };

      const prepareOnClaude = (s: Situation) =>
        prepareFixture(kit, kit.sandbox[s.sandbox], { ...fixtureOf(s), provider: 'claude' });

      const compare = async (): Promise<Outcome> => {
        // Every Job runs on real Claude (Proposal R8.27), the first three without a model of the Runner.
        await runSituation(REPOSITORY, async () => {
          await changeHostSettings(kit, (s) => withModel(withProviderSlots(s, 'claude', count), 'claude', REPOSITORY.runner), count);
          await requireProvider(kit, 'claude', count);
        });
        await runSituation(OTHER_ITEMS, () => prepareOnClaude(OTHER_ITEMS));
        await runSituation(NO_FILE, async () => {}, judgeNoFile);
        await runSituation(
          RUNNER,
          async () => {
            await changeHostSettings(kit, (s) => withModel(s, 'claude', RUNNER.runner), count);
            await prepareOnClaude(RUNNER);
          },
          judgeOverride,
        );
        const wrong = reads.filter((r) => !r.ok);
        c.hold(
          'R6.28',
          `the Repository variable NIBFIN_MODEL=${VARIABLE} chose no model`,
          wrong.length === 0,
          (wrong.length ? wrong : reads).map((r) => r.text).join(' | '),
          // Failing reads that only lack a model show no model the variable chose.
          wrong.every((r) => !r.named),
        );
        return c.outcome();
      };
      const body = async (): Promise<Outcome> => {
        // Preparing the execution sandbox waits until every slot is idle, also of work left in the peer.
        await quiesceSandbox(kit, peer);
        await prepareFixture(kit, execution, fixtureOf(REPOSITORY));
        await prepareFixture(kit, peer, fixtureOf(NO_FILE));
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
