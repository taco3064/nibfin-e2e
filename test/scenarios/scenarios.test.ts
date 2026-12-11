import { createHash } from 'node:crypto';
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CASES, configRejections, names } from '../../scenarios/config-rejections.ts';
import { REJECTIONS, withAccepted } from './config-cases.ts';
import { hostMemoryCheck } from '../../scenarios/host-memory-check.ts';
import { imageProvenance } from '../../scenarios/image-provenance.ts';
import { OVERRIDE_MARKER } from '../../scenarios/lib/files.ts';
import { runFirstJob } from '../../scenarios/lib/single.ts';
import { firstSession, modelChoice, shapeProbeLine } from '../../scenarios/model-choice.ts';
import { createGitHub } from '../../src/host/github.ts';
import { EXEC, PEER, mainFiles } from './kit.ts';
import { eventLine, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';
import { ctxFor, simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';

const init = (model: string) =>
  `2026-11-26T00:00:01Z {"type":"system","subtype":"init","model":"${model}","mcp_servers":[]}`;
/** Nibfin's marked pending comment naming the Job that wrote it (`{job}` is replaced by the simulator). */
const pend = (text: string) => `<!-- nibfin:pending -->\n- Code: CONFIG_INVALID\n- Run: job {job}\n\n${text}`;
const ALL_NAMES = [...new Set(['.nibfin/settings.json', ...REJECTIONS.flatMap((k) => k.names)])].join(', ');

test('config-rejections: every case passes when Nibfin rejects it with pending and a comment naming the item', async () => {
  const sim = withAccepted(() => ({
    labels: ['pending'],
    comments: [pend(`CONFIG_INVALID: .nibfin/settings.json is not valid: ${ALL_NAMES}. Fix it, then remove pending.`)],
    log: '2026-11-26T00:00:00Z CONFIG_INVALID\n',
  }));
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'passed', out.reason);
  const writes = sim.fake.writes.filter((w) => w === `POST /repos/${EXEC}/issues`);
  equal(writes.length, CASES.length);
  deepEqual(
    sim.repo(EXEC).issues.map((i) => i.state),
    CASES.map(() => 'closed'),
  );
});

test('config-rejections: items are matched as whole words', () => {
  equal(names('unknown skill "shap"; valid: accept, deliver, scope, shape', 'shap'), true);
  equal(names('valid: accept, deliver, scope, shape', 'shap'), false);
  equal(names('path ../outside.md is outside the workspace', '../outside.md'), true);
  equal(names('see .nibfin/settings.json.bak', '.nibfin/settings.json'), true);
});

test('config-rejections: a comment listing only the valid role names does not name the wrong one', async () => {
  let n = 0;
  const sim = withAccepted(() =>
    n++ === 1
      ? { labels: ['pending'], comments: [pend('.nibfin/settings.json: valid skills are accept, deliver, scope, shape')] }
      : { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)] },
  );
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  match(out.reason, /R7\.5: wrong role name: the comment names .* \(observed: missing shap; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: .*; read 0 s after the stage Job was seen completed \(waited up to 300 s\)\)/);
});

test('config-rejections: a case whose comment misses an item, or where an agent ran, fails naming the case', async () => {
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    if (i === 1) return { labels: ['pending'], comments: [pend('.nibfin/settings.json: unknown skill shap')], log: '' };
    if (i === 5) return { labels: ['shaped'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: init('claude-opus-4-5') };
    // A scripted agent prints no CLI init event; its Shape comment still shows it ran (R8.26).
    if (i === 6)
      return { labels: ['pending'], comments: [`<!-- nibfin:shape-blocked -->\n.nibfin/settings.json ${ALL_NAMES}`], log: '' };
    return { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'failed');
  match(out.reason, /R7\.5: wrong role name: the comment names .* \(observed: missing accept, deliver, scope, shape; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: /);
  match(out.reason, /R7\.4: removed allowedDomains: the Issue gets pending \(observed: labels: scope, shaped; read 0 s after the stage Job was seen completed \(waited up to 300 s\)\)/);
  match(out.reason, /R7\.4: removed allowedDomains: no agent ran \(observed: an agent ran: the Issue got shaped\)/);
  match(
    out.reason,
    /R7\.10: removed writerBackend: no agent ran \(observed: an agent ran: the Issue has a Shape comment \(marker shape-blocked\)\)/,
  );
  equal(/R7\.1:/.test(out.reason), false);
});

const caseIndex = (name: string) => CASES.findIndex((k) => k.name === name);
const rejectionNamed = (name: string | undefined) => REJECTIONS.find((k) => k.name === name) as (typeof REJECTIONS)[number];
const R77 = CASES.flatMap((k, i) => (k.expect !== 'accepted' && k.rule === 'R7.7' ? [i] : []));

test('config-rejections: an R7.7 case passes when its comment names only the rejected path, not .nibfin/settings.json', async () => {
  equal(R77.length, 3);
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    if (R77.includes(i))
      return {
        labels: ['pending'],
        comments: [pend(`CONFIG_INVALID: skill path ${rejectionNamed(CASES[i]?.name).names.join(', ')} was rejected.`)],
        log: '2026-11-26T00:00:00Z CONFIG_INVALID\n',
      };
    return { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'passed', out.reason);
});

test('config-rejections: an R7.7 case whose comment names .nibfin/settings.json but not its path fails naming the path', async () => {
  const target = caseIndex('path outside the workspace');
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    if (i === target)
      return { labels: ['pending'], comments: [pend('CONFIG_INVALID: .nibfin/settings.json has an invalid skill path')], log: '' };
    return { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'failed');
  match(
    out.reason,
    /R7\.7: path outside the workspace: the comment names \.\.\/outside\.md \(observed: missing \.\.\/outside\.md; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: /,
  );
  equal(/R7\.7: (symlink escape|missing file)/.test(out.reason), false);
});

test('config-rejections: the old-root-file case passes when the comment names both paths, and fails when it names only the old one', async () => {
  const old = caseIndex('only the old root file');
  const run = async (text: string) => {
    let n = 0;
    const sim = withAccepted(() => ({ labels: ['pending'], comments: [pend(n++ === old ? text : `.nibfin/settings.json ${ALL_NAMES}`)], log: '' }));
    return configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  };
  const both = await run('CONFIG_INVALID: .nibfin.json in the repository root is no longer read; move it to .nibfin/settings.json.');
  equal(both.status, 'passed', both.reason);
  const onlyOld = await run('CONFIG_INVALID: .nibfin.json is invalid');
  equal(onlyOld.status, 'failed');
  match(onlyOld.reason, /R7\.2: only the old root file: the comment names \.nibfin\.json, \.nibfin\/settings\.json \(observed: missing \.nibfin\/settings\.json; /);
});

test('config-rejections: the old-root-file case fails R7.2 when its Job ran an agent, naming what was observed', async () => {
  const old = caseIndex('only the old root file');
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    if (i === old) return { labels: ['shaped'], comments: [pend('.nibfin.json .nibfin/settings.json')], log: init('claude-opus-4-5') };
    return { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'failed');
  match(out.reason, /R7\.2: only the old root file: no agent ran \(observed: an agent ran: /);
});

test('config-rejections: a non-R7.7 case whose comment lacks .nibfin/settings.json still fails', async () => {
  const syntax = caseIndex('JSON syntax error');
  const domains = caseIndex('removed allowedDomains');
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    if (i === syntax)
      return { labels: ['pending'], comments: [pend('CONFIG_INVALID: unexpected end of JSON input')], log: '' };
    if (i === domains)
      return { labels: ['pending'], comments: [pend('CONFIG_INVALID: allowedDomains was removed')], log: '' };
    return { labels: ['pending'], comments: [pend(`.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  const out = await configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
  equal(out.status, 'failed');
  match(out.reason, /R7\.2: JSON syntax error: the comment names \.nibfin\/settings\.json \(observed: missing \.nibfin\/settings\.json; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: /);
  match(
    out.reason,
    /R7\.4: removed allowedDomains: the comment names \.nibfin\/settings\.json, allowedDomains \(observed: missing \.nibfin\/settings\.json; judged the pending comment of job [0-9a-f-]{36}: read 1 comment: /,
  );
});

/** The R7.13 cases, each with the wrong name its comment must hold and the product's line for it. */
const MODELS = [
  { name: 'unknown models provider', wrong: 'claud', line: '$.models.claud: unknown key' },
  { name: 'unknown models item', wrong: 'delivr', line: '$.models.claude.delivr: unknown key' },
];

/** Runs the scenario with the given comment on each R7.13 case's Issue; every other case is rejected properly. */
async function withModelsComments(comment: (m: (typeof MODELS)[number]) => string) {
  let n = 0;
  const sim = withAccepted(() => {
    const i = n++;
    const m = MODELS.find((x) => caseIndex(x.name) === i);
    return { labels: ['pending'], comments: [pend(m ? comment(m) : `.nibfin/settings.json ${ALL_NAMES}`)], log: '' };
  });
  return configRejections(() => sim.kit).run({ ...ctxFor(), start: sim.start });
}

test('config-rejections: the R7.13 cases pass when the comment names the wrong provider or item, without the valid names', async () => {
  deepEqual(
    REJECTIONS.filter((k) => k.rule === 'R7.13').map((k) => k.name),
    MODELS.map((m) => m.name),
  );
  const out = await withModelsComments((m) => `CONFIG_INVALID: .nibfin/settings.json is invalid:\n${m.line}`);
  equal(out.status, 'passed', out.reason);
  for (const m of MODELS) ok(out.reason.includes(`R7.13: ${m.name}: the comment names .nibfin/settings.json, ${m.wrong}`), out.reason);
});

for (const [what, comment] of [
  ['only models', 'CONFIG_INVALID: .nibfin/settings.json is invalid: $.models: unknown key'],
  ['only the correct spellings', 'CONFIG_INVALID: .nibfin/settings.json: models takes claude and deliver'],
] as const)
  test(`config-rejections: an R7.13 case whose comment names ${what} fails naming the missing name and the comment`, async () => {
    const out = await withModelsComments(() => comment);
    equal(out.status, 'failed');
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const m of MODELS)
      match(
        out.reason,
        new RegExp(
          esc(`R7.13: ${m.name}: the comment names .nibfin/settings.json, ${m.wrong} (observed: missing ${m.wrong}; judged the pending comment of job `) +
            '[0-9a-f-]{36}' +
            esc(`: read 1 comment: #1 marker pending "${comment}"; read 0 s after`),
        ),
      );
  });

test('host-memory-check: a token in the comment is not printed in the passed result', async () => {
  const sim = simulate(() => ({
    memory: 0,
    labels: ['pending'],
    comments: ['STAGE_HOST_MEMORY_LOW: 1024g memory needed; claude-token-value; remove pending.'],
    log: 'checking memory\n',
  }));
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(out.reason.includes('claude-token-value'), false);
  match(out.reason, /STAGE_HOST_MEMORY_LOW: 1024g memory needed; \[secret value removed by nibfin-e2e\]/);
});

const MEMORY_SHORT = () => ({
  memory: 0,
  labels: ['pending'],
  comments: [
    'STAGE_HOST_MEMORY_LOW: the host has 7 GiB free memory, 1024g is needed. Free memory, then remove pending.',
  ],
  log: 'checking memory\n',
});

/** Replaces the kit's GitHub client with one whose requests `answer` may intercept. */
function intercept(sim: ReturnType<typeof simulate>, answer: (path: string, method: string) => Response | undefined) {
  const inner = sim.kit.fetch;
  sim.kit.github = createGitHub(
    () => 'tok',
    async (input, init) => answer(new URL(String(input)).pathname, init?.method ?? 'GET') ?? inner(input, init),
  );
}

const COMMENTS_FAIL = (path: string) =>
  /^\/repos\/o\/exec\/issues\/\d+\/comments$/.test(path)
    ? new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 })
    : undefined;

const MEMORY_LIMITS = '1024g';

test('host-memory-check: a job estimate above the free host memory, pending and a memory comment pass; an agent run fails; jobMemory is restored', async () => {
  let atJob: unknown;
  const good = simulate(() => ({ ...MEMORY_SHORT(), during: () => (atJob = good.nibfin.restarts.at(-1)?.jobMemory) }));
  const before = good.nibfin.settings();
  const out = await hostMemoryCheck(() => good.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(atJob, MEMORY_LIMITS, 'the jobMemory nibfin-host had loaded when the Job ran');
  deepEqual(good.nibfin.restarts.map((s) => s.jobMemory), [MEMORY_LIMITS, undefined]);
  deepEqual(good.nibfin.settings(), before);
  equal(good.fake.writes.some((w) => w.includes('/actions/variables')), false);

  const bad = simulate(() => ({ memory: 3e9, labels: ['shaped'], comments: [] }));
  bad.nibfin.install({ scripted: 2 }, { jobMemory: '4g' });
  const failed = await hostMemoryCheck(() => bad.kit).run(ctxFor());
  equal(failed.status, 'failed');
  match(failed.reason, /R6\.3: the container has no memory or CPU limit of its own/);
  match(failed.reason, /R6\.3: the Issue gets pending/);
  match(failed.reason, /R6\.3: no agent ran/);
  deepEqual(bad.nibfin.restarts.map((s) => s.jobMemory), [MEMORY_LIMITS, '4g']);
});

test('host-memory-check: on Windows the job memory is set and restored inside the podman machine VM', async () => {
  const sim = simulate(MEMORY_SHORT, {
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[2] !== 'ssh') return undefined;
      const script = argv[4] as string;
      const written = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(script)?.[1];
      if (written) writeFileSync(sim.nibfin.file, Buffer.from(written, 'base64'));
      else if (script.includes('systemctl')) sim.nibfin.respond(['systemctl', '--user', 'restart', 'nibfin-host-1-e2e.service']);
      else return { stdout: `nibfin-e2e-settings ${readFileSync(sim.nibfin.file).toString('base64')}\n` };
      return {};
    },
  });
  sim.kit.platform = 'windows';
  sim.nibfin.install({ scripted: 2 }, { jobMemory: '4g' });
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(sim.nibfin.restarts.map((s) => s.jobMemory), [MEMORY_LIMITS, '4g']);
  equal(sim.calls.some((c) => c.argv[0] === 'systemctl'), false);
});

test('host-memory-check: a throw in the body still closes the Issue, then restores jobMemory, and reports the original error', async () => {
  const sim = simulate(MEMORY_SHORT);
  intercept(sim, COMMENTS_FAIL);
  const openAtRestart: number[] = [];
  const { onRestart } = sim.nibfin;
  sim.nibfin.onRestart = () => {
    openAtRestart.push(sim.repo(EXEC).issues.filter((i) => i.state === 'open').length);
    onRestart();
  };
  await rejects(hostMemoryCheck(() => sim.kit).run(ctxFor()), (e: Error) => {
    match(e.message, /500/);
    equal(e.message.includes('restoring'), false);
    return true;
  });
  deepEqual(sim.repo(EXEC).issues.map((i) => i.state), ['closed']);
  deepEqual(openAtRestart, [0, 0]);
  deepEqual(sim.nibfin.restarts.map((s) => s.jobMemory), [MEMORY_LIMITS, undefined]);
});

test('host-memory-check: a failed restore fails the pass as run state', async () => {
  let restarts = 0;
  const sim = simulate(MEMORY_SHORT, {
    respond: (argv) => (argv[0] === 'systemctl' && ++restarts === 2 ? { code: 5, stderr: 'Unit not found' } : undefined),
  });
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  deepEqual([out.status, out.reason], [
    'failed',
    "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1-e2e.service exited 5: Unit not found",
  ]);
});

const probe = (...lines: string[]) => '```e2e-probe\n' + lines.join('\n') + '\n```';
const DEFAULT_PROBE = probe('marker=e2e-override-299', 'first_instruction_line=' + OVERRIDE_MARKER);

const session = (model: string) => `cloning\n[agent] session started: 5d1c (${model})\n[agent] working\n`;

/** The situations of model-choice in their order, as the failure text names each with what its sources name. */
const SITUATIONS = {
  repository: {
    repo: EXEC,
    model: 'claude-sonnet-5-5',
    models: { claude: { shape: 'sonnet' } },
    sources: `the station's NIBFIN_MODEL not set, .nibfin/settings.json models {"claude":{"shape":"sonnet"}}, Repository variable haiku, Core's default opus`,
    name: 'Repository model used',
    rules: ['R7.11'],
  },
  other: {
    repo: EXEC,
    model: 'claude-opus-5-5',
    models: { claude: { deliver: 'sonnet' }, codex: { shape: 'fable' } },
    sources: `the station's NIBFIN_MODEL not set, .nibfin/settings.json models {"claude":{"deliver":"sonnet"},"codex":{"shape":"fable"}}, Repository variable haiku, Core's default opus`,
    name: 'default otherwise',
    rules: ['R7.11', 'R6.27'],
  },
  noFile: {
    repo: PEER,
    model: 'claude-opus-5-5',
    models: undefined,
    sources: "the station's NIBFIN_MODEL not set, no .nibfin/settings.json, Repository variable haiku, Core's default opus",
    name: 'no .nibfin/settings.json',
    rules: ['R6.27'],
  },
  runner: {
    repo: EXEC,
    model: 'claude-sonnet-5-5',
    models: { claude: { shape: 'opus' } },
    sources: `the station's NIBFIN_MODEL sonnet, .nibfin/settings.json models {"claude":{"shape":"opus"}}, Repository variable haiku, Core's default opus`,
    name: 'Runner wins',
    rules: ['R6.26'],
  },
} as const;
type SituationKey = keyof typeof SITUATIONS;
const KEYS = Object.keys(SITUATIONS) as SituationKey[];

/**
 * `jobs`: what differs from a passing Job, by situation. `later`: runs on the first job-log fetch of
 * each Job, which comes after runFirstJob captured what it saw at shaped. `failRestart`: the number
 * of the nibfin-host restart that fails.
 */
function modelSim(
  opts: {
    failRestart?: number;
    runners?: number;
    jobs?: Partial<Record<SituationKey, JobPlan>>;
    later?: (key: SituationKey, issue: number) => void;
  } = {},
) {
  let restarts = 0;
  /** The situation of each Issue, in the order their Jobs ran. */
  const ran = new Map<number, SituationKey>();
  /** While each Job ran: the claude setting nibfin-host had loaded, main's models, the Repository variable and the Issue's labels. */
  const atJob: Partial<Record<SituationKey, unknown[]>> = {};
  const sim = simulate(
    (repo, issue) => {
      const key = KEYS.find((k) => SITUATIONS[k].repo === repo && ![...ran.values()].includes(k));
      if (!key) throw new Error(`an unexpected Job of ${repo}#${issue}`);
      ran.set(issue, key);
      const plan = opts.jobs?.[key];
      return {
        log: session(SITUATIONS[key].model),
        comments: repo === EXEC ? [DEFAULT_PROBE] : [],
        labels: ['shaped'],
        ...plan,
        during: () => {
          const config = mainFiles(sim, repo)?.get('.nibfin/settings.json')?.content;
          atJob[key] = [
            sim.nibfin.restarts.at(-1)?.providers.claude,
            config === undefined ? undefined : JSON.parse(config).models,
            sim.repo(repo).variableValues.get('NIBFIN_MODEL'),
            [...(sim.repo(repo).issues.find((i) => i.number === issue)?.labels ?? [])],
          ];
          plan?.during?.();
        },
      };
    },
    {
      runners: opts.runners,
      respond: (argv) =>
        argv[0] === 'systemctl' && ++restarts === opts.failRestart ? { code: 1, stderr: 'Unit not found' } : undefined,
    },
  );
  const before = sim.nibfin.settings();
  if (opts.later) {
    const later = opts.later;
    const inner = sim.kit.exec;
    const done = new Set<number>();
    sim.kit.exec = async (argv, o) => {
      const issue = argv.includes('log') ? [...sim.jobs.values()].find((j) => j.id === argv.at(-1))?.issue : undefined;
      if (issue !== undefined && !done.has(issue)) {
        done.add(issue);
        later(ran.get(issue) as SituationKey, issue);
      }
      return inner(argv, o);
    };
  }
  /** The Issue of a situation, once its Job ran. */
  const issueOf = (key: SituationKey) =>
    sim.repo(SITUATIONS[key].repo).issues.find((i) => ran.get(i.number) === key);
  /** Nothing of the scenario is left: the settings, also as loaded, the Issues and the library variable. */
  const restored = () => {
    deepEqual(sim.nibfin.settings(), before);
    deepEqual(sim.nibfin.restarts.at(-1), before);
    for (const r of [EXEC, PEER]) {
      deepEqual(sim.repo(r).variables, []);
      equal(sim.repo(r).issues.every((i) => i.state === 'closed'), true);
    }
  };
  return { sim, before, restored, atJob, ran, issueOf };
}

for (const runners of [2, 4])
  test(`model-choice: passes with four Jobs one after the other, three without a Runner model and one with it, on a host with ${runners} slots`, async () => {
    const { sim, before, restored, atJob, ran, issueOf } = modelSim({ runners });
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'passed', out.reason);
    deepEqual([...ran.values()], KEYS);
    for (const key of KEYS) {
      const { name, model, sources, rules } = SITUATIONS[key];
      for (const rule of rules) ok(out.reason.includes(`${rule}: ${name}: `), out.reason);
      ok(out.reason.includes(`(${model}, sources: ${sources})`), out.reason);
      // No pause while the Shape can still read it; pause only after the Shape was published.
      // The station's entry for claude holds only the model: the job count is the station's.
      const claude = key === 'runner' ? { model: 'sonnet' } : {};
      deepEqual(atJob[key], [claude, SITUATIONS[key].models, 'haiku', ['scope']]);
      equal(issueOf(key)?.labels?.includes('pause'), true);
    }
    // One Job at a time.
    deepEqual(sim.openAtStart, [1, 1, 1, 1]);
    // Every slot runs on Claude (R8.27), first without a model, then with one, and then as before.
    deepEqual(sim.nibfin.restarts.map((s) => [s.slots, s.providers]), [
      [runners, { claude: {} }],
      [runners, { claude: { model: 'sonnet' } }],
      [before.slots, before.providers],
    ]);
    deepEqual(
      sim.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.slice(2).join(' ')),
      Array(3).fill('restart nibfin-host-1-e2e.service'),
    );
    restored();
  });

test('model-choice: a model the Runner had before is removed for the situations without one, and put back', async () => {
  const { sim, atJob } = modelSim();
  sim.nibfin.install({ scripted: 2, claude: 0 });
  const before = sim.nibfin.settings();
  before.providers.claude = { slots: 0, model: 'fable' };
  writeFileSync(sim.nibfin.file, JSON.stringify(before));
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(atJob.repository?.[0], {});
  deepEqual(sim.nibfin.settings(), before);
});

test('model-choice: Issues and stages an earlier scenario left in both sandboxes end before the slots switch to Claude', async () => {
  const { sim, restored } = modelSim();
  // Each stage ends only when it is stopped, and keeps a slot busy until then.
  const left: FakeContainer[] = [EXEC, PEER].map((repo, i) => ({
    id: `left${i}`, repo, issue: 7, job: jobId(i + 1), stage: 'deliver', provider: 'scripted', startedAt: 0,
  }));
  for (const c of left) {
    sim.repo(c.repo).issues.push({ number: 7, node_id: 'I7', state: 'open', labels: ['shaped'], comments: [] });
    sim.nibfin.containers.push(c);
  }
  sim.nibfin.busy = { scripted: 2 };
  const stopped: string[] = [];
  const inner = sim.kit.exec;
  sim.kit.exec = async (argv, o) => {
    const c = left.find((x) => x.id === argv.at(-1));
    if (!c) return inner(argv, o);
    if (argv[1] === 'stop') {
      // Closed first, so no further stage follows the stopped one.
      equal(sim.repo(c.repo).issues[0]?.state, 'closed');
      stopped.push(c.repo);
      c.endedAt = sim.kit.now();
      sim.nibfin.busy.scripted = (sim.nibfin.busy.scripted ?? 0) - 1;
      sim.events.emitFor(c.repo, eventLine('died', c));
      return { code: 0, stdout: '', stderr: '' };
    }
    const Labels = Object.fromEntries(
      Object.entries({ repo: c.repo, issue: '7', job: c.job, stage: c.stage, provider: c.provider }).map(([k, v]) => [`io.github.taco3064.nibfin.${k}`, v]),
    );
    return { code: 0, stdout: JSON.stringify([{ ImageName: 'nibfin', HostConfig: {}, Config: { Env: [], Labels } }]), stderr: '' };
  };
  const atRestart: unknown[] = [];
  const { onRestart } = sim.nibfin;
  sim.nibfin.onRestart = () => {
    atRestart.push([
      [EXEC, PEER].flatMap((r) => sim.repo(r).issues.filter((i) => i.state === 'open')).length,
      sim.nibfin.containers.filter((c) => c.endedAt === undefined).length,
    ]);
    onRestart();
  };
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(stopped, [PEER, EXEC]);
  // The same holds at the second switch, after the Jobs without a Runner model, and at the restore.
  deepEqual(atRestart, [[0, 0], [0, 0], [0, 0]]);
  restored();
});

for (const [key, model] of [
  ['repository', 'claude-opus-5-5'],
  ['repository', 'claude-haiku-5-5'],
  ['other', 'claude-sonnet-5-5'],
  ['other', 'claude-fable-5-2'],
  ['other', 'claude-haiku-5-5'],
  ['noFile', 'claude-sonnet-5-5'],
  ['noFile', 'claude-haiku-5-5'],
  ['runner', 'claude-opus-5-5'],
  ['runner', 'claude-haiku-5-5'],
] as const)
  test(`model-choice: ${model} in the situation "${SITUATIONS[key].name}" fails its rules naming the situation, the model and each source`, async () => {
    const { sim, restored, ran } = modelSim({ jobs: { [key]: { log: session(model) } } });
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'failed');
    const { name, sources, rules } = SITUATIONS[key];
    const failures = out.reason.split('; ');
    deepEqual(failures.map((f) => f.split(':')[0]), [...rules, ...(model.includes('haiku') ? ['R6.28'] : [])]);
    for (const f of failures) {
      ok(f.includes(`${name}: `), f);
      ok(f.includes(`${model}, sources: ${sources})`), f);
    }
    // A wrong model does not stop the later situations.
    deepEqual([...ran.values()], KEYS);
    restored();
  });

test('model-choice: a log without a session line, or without a model in it, fails naming which', async () => {
  const { sim } = modelSim({
    jobs: { runner: { log: '[agent] session started: 5d1c\n' }, noFile: { log: 'no agent output\n' } },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R6\.26: [^;]*\(observed: the session line names no model, sources: the station's NIBFIN_MODEL sonnet, /);
  match(out.reason, /R6\.27: no \.nibfin\/settings\.json: [^;]*\(observed: the Job log has no session line, sources: /);
  match(out.reason, /R6\.28: [^;]*\(observed: no \.nibfin\/settings\.json: the Job log has no session line, [^;|]* \| Runner wins: the session line names no model, [^;|]*$/);
  match(out.reason, /R7\.2: [^;]*\(observed: the Job log has no session line; labels when shaped was observed: scope, shaped/);
});

test('model-choice: a log that cannot be read fails naming its error', async () => {
  const { sim, restored } = modelSim({
    later: (key) => {
      if (key === 'noFile') sim.nibfin.logs.clear();
    },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R6\.27: [^;]*\(observed: the Job log could not be read: .*no log of job/);
  equal(out.reason.includes('R6.26'), false, out.reason);
  restored();
});

test('model-choice: firstSession reads the first session line only, with and without an id and a model', () => {
  deepEqual(firstSession('[agent] session started: 5d1c-a (claude-opus-4-5)\r\n[agent] x\r\n'), { model: 'claude-opus-4-5' });
  deepEqual(firstSession('[agent] session started: (no id) (claude-opus-4-5[1m])'), { model: 'claude-opus-4-5[1m]' });
  deepEqual(firstSession('[agent] session started: (no id)'), {});
  deepEqual(firstSession('[agent] session started: 5d1c\n[agent] session started: 5d1c (claude-haiku-4-5)'), {});
  // The agent's own text has the same prefix, but always comes after the real line.
  deepEqual(firstSession('[agent] session started: a (claude-sonnet-4-5)\n[agent] session started: b (claude-haiku-4-5)'), { model: 'claude-sonnet-4-5' });
  equal(firstSession('a note: [agent] session started: b (claude-haiku-4-5)\n[agent] the session started: c (x)'), undefined);
});

test('model-choice: shapeProbeLine names where the override marker was read', () => {
  const at = (...bodies: string[]) => shapeProbeLine(bodies.map((body) => ({ body })), []);
  deepEqual(at(DEFAULT_PROBE), {
    ok: true,
    detail: 'no Shape comment; fallback: comment #1 of 1, the latest with an e2e-probe block: first_instruction_line is the override marker',
  });
  deepEqual(at(SHAPE(DEFAULT_PROBE), DEFAULT_PROBE), { ok: true, detail: 'the Shape comment: first_instruction_line is the override marker' });
});

test('model-choice: R7.2 holds when the peer showed shaped at the wait and lost it before the check', async () => {
  const { sim, issueOf } = modelSim({
    later: (key) => {
      const issue = issueOf(key);
      if (key === 'noFile' && issue) issue.labels = (issue.labels ?? []).filter((l) => l !== 'shaped');
    },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(issueOf('noFile')?.labels?.includes('shaped'), false);
});

const SHAPE = (p: string) => `<!-- nibfin:shape -->\n## Goal\n\n${p}`;

test('model-choice: R7.6 reads the Shape comment captured at shaped, not a later probe comment', async () => {
  const { sim, issueOf } = modelSim({
    jobs: { runner: { comments: ['an earlier note', SHAPE(DEFAULT_PROBE)] } },
    later: (key) => {
      if (key === 'runner')
        issueOf(key)?.comments?.push(probe('first_instruction_line=other'), SHAPE(probe('first_instruction_line=later')));
    },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(issueOf('runner')?.comments?.length, 4);
});

for (const [name, shapeComments, expected] of [
  [
    'no Shape comment and no probe',
    ['just text'],
    /R7\.6: [^;]*\(observed: no Shape comment and no comment with an e2e-probe block \(1 comments\)\)/,
  ],
  [
    'a Shape comment without a probe block',
    [DEFAULT_PROBE, SHAPE('no probe here')],
    /R7\.6: [^;]*\(observed: the Shape comment has no e2e-probe block\)/,
  ],
  [
    'a probe without first_instruction_line',
    [SHAPE(probe('marker=e2e-override-299', 'uid=1000', 'marker=again'))],
    /R7\.6: [^;]*\(observed: the e2e-probe block in the Shape comment has no first_instruction_line; its keys: marker, uid\)/,
  ],
  [
    'a probe without first_instruction_line in the fallback',
    [probe('uid=1000')],
    /R7\.6: [^;]*\(observed: the e2e-probe block in no Shape comment; fallback: comment #1 of 1, the latest with an e2e-probe block has no first_instruction_line; its keys: uid\)/,
  ],
] as const) {
  test(`model-choice: R7.6 fails naming the case: ${name}`, async () => {
    const { sim } = modelSim({ jobs: { runner: { comments: [...shapeComments] } } });
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'failed');
    match(out.reason, expected);
    equal(/R7\.2|R6\.28/.test(out.reason), false, out.reason);
  });
}

test('model-choice: R7.6 quotes a wrong first line up to its bound, with secrets removed', async () => {
  const secret = 'sandbox-token-value';
  const long = `You are ${secret} ${'x'.repeat(300)}`;
  const { sim } = modelSim({ jobs: { runner: { comments: [SHAPE(probe('first_instruction_line=' + long))] } } });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const m = /first_instruction_line in the Shape comment is "([^"]*)"/.exec(out.reason);
  ok(m, out.reason);
  equal((m[1] ?? '').length, 120);
  equal(out.reason.includes(secret), false);
  match(m[1] ?? '', /^You are \[secret value removed by nibfin-e2e\] x+$/);
});

for (const key of KEYS)
  for (const [what, shapeLabels, cause] of [
    ['ends without shaped', [], /the Shape Job of o\/(exec|peer)#\d+ ended and no shaped followed within 300 s; o\/(exec|peer)#\d+ labels \[scope\]; latest comment: /],
    ['ends with pending', ['pending'], /the Shape of o\/(exec|peer)#\d+ ended with pending; o\/(exec|peer)#\d+ labels \[scope, pending\]/],
  ] as const)
    test(`model-choice: a Shape that ${what} in the situation "${SITUATIONS[key].name}" stops the scenario naming both, and everything is restored`, async () => {
      const { sim, restored, ran, issueOf } = modelSim({ jobs: { [key]: { labels: [...shapeLabels] } } });
      const out = await modelChoice(() => sim.kit).run(ctxFor());
      equal(out.status, 'failed');
      const { name, sources } = SITUATIONS[key];
      ok(out.reason.startsWith(`${name} (${sources}): the Shape `), out.reason);
      match(out.reason, cause);
      equal(/timed out/.test(out.reason), false);
      deepEqual([...ran.values()], KEYS.slice(0, KEYS.indexOf(key) + 1));
      equal(issueOf(key)?.labels?.includes('pause'), false);
      restored();
    });

test('model-choice: a situation that throws keeps the checks that had failed before it', async () => {
  const { sim, restored } = modelSim({
    jobs: { repository: { log: session('claude-opus-5-5') }, runner: { labels: ['pending'] } },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /^R7\.11: Repository model used: [^;]*\(observed: claude-opus-5-5, sources: [^;]*\); Runner wins \([^;]*\): the Shape of o\/exec#\d+ ended with pending/,
  );
  restored();
});

test('model-choice: a scenario cut off by its time limit still restores the settings and removes the variable', async () => {
  const { sim, before, ran } = modelSim({ jobs: { runner: { during: () => sim.abort('time limit of 120 min ran out') } } });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /time limit of 120 min ran out/);
  deepEqual([...ran.values()], KEYS);
  deepEqual([sim.nibfin.settings(), sim.nibfin.restarts.at(-1)], [before, before]);
  for (const r of [EXEC, PEER]) {
    deepEqual(sim.repo(r).variables, []);
    equal(sim.repo(r).issues.every((i) => i.state === 'closed'), true);
  }
});

test('model-choice: a failed restore fails the scenario as run state, and the variable is still removed', async () => {
  const { sim } = modelSim({ failRestart: 3 });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  deepEqual([out.status, out.reason], [
    'failed',
    "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1-e2e.service exited 1: Unit not found",
  ]);
  for (const r of [EXEC, PEER]) deepEqual(sim.repo(r).variables, []);
});

test('model-choice: a variable that cannot be removed fails the scenario beside its own failure', async () => {
  for (const shapeLabels of [['shaped'], ['pending']]) {
    const { sim } = modelSim({ jobs: { noFile: { labels: shapeLabels } } });
    intercept(sim, (path, method) =>
      method === 'DELETE' && path === `/repos/${EXEC}/actions/variables/NIBFIN_MODEL` ? new Response(null, { status: 204 }) : undefined,
    );
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'failed');
    match(out.reason, /removing the library variables failed: o\/exec: variables read back wrong: NIBFIN_MODEL is "haiku", expected null$/);
    equal(out.reason.startsWith('no .nibfin/settings.json ('), shapeLabels[0] === 'pending', out.reason);
    deepEqual(sim.repo(PEER).variables, []);
  }
});

function registry(index: unknown, attestations: unknown[], verify = 0) {
  const bytes = Buffer.from(JSON.stringify(index));
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const sim = simulate(() => ({}), {
    respond: (argv) =>
      argv[0] === 'gh' ? { code: verify, stderr: verify ? 'no matching attestation' : '' } : undefined,
  });
  sim.kit.workDir = mkdtempSync(join(tmpdir(), 'e2e-image-'));
  const auth: (string | null)[] = [];
  sim.kit.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') return new Response(JSON.stringify({ token: 'anon' }));
    if (url.pathname === `/v2/taco3064/nibfin/manifests/${digest}`)
      return (auth.push(new Headers(init?.headers).get('authorization')), new Response(bytes));
    return new Response('{}', { status: 404 });
  };
  sim.kit.github = createGitHub(
    () => 'tok',
    async (input) =>
      new URL(String(input)).pathname === `/repos/taco3064/nibfin-core/attestations/${digest}`
        ? new Response(JSON.stringify({ attestations }))
        : new Response('{"message":"Not Found"}', { status: 404 }),
  );
  return { sim, digest, auth };
}

const statement = Buffer.from(JSON.stringify({ predicateType: 'https://slsa.dev/provenance/v1' })).toString('base64');
const multiArch = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    { platform: { os: 'linux', architecture: 'amd64' } },
    { platform: { os: 'linux', architecture: 'arm64' } },
    { platform: { os: 'unknown', architecture: 'unknown' } },
  ],
};

test('image-provenance: a multi-arch index with a verified attestation passes; gh gets the sandbox token only as GH_TOKEN', async () => {
  const { sim, digest, auth } = registry(multiArch, [{ bundle: { dsseEnvelope: { payload: statement } } }]);
  const out = await imageProvenance(() => sim.kit).run(ctxFor({ nibfin: { imageDigest: digest } }));
  equal(out.status, 'passed', out.reason);
  deepEqual(auth, ['Bearer anon']);
  const gh = sim.calls.find((c) => c.argv[0] === 'gh');
  deepEqual(gh?.argv.slice(1, 3), ['attestation', 'verify']);
  deepEqual(gh?.argv.slice(-4), [
    '--repo',
    'taco3064/nibfin-core',
    '--predicate-type',
    'https://slsa.dev/provenance/v1',
  ]);
  equal(gh?.options.ghToken, 'sandbox-token-value');
  equal(gh?.argv.includes('sandbox-token-value'), false);
});

test('image-provenance: a single-arch image, no attestation or a failed verify fails', async () => {
  const single = registry({ ...multiArch, manifests: [multiArch.manifests[0]] }, []);
  const out = await imageProvenance(() => single.sim.kit).run(ctxFor({ nibfin: { imageDigest: single.digest } }));
  equal(out.status, 'failed');
  match(out.reason, /R8\.1: the image is an index with linux\/amd64 and linux\/arm64 \(observed: .*linux\/amd64\)/);
  match(out.reason, /R8\.1: nibfin-core lists an attestation for the digest \(observed: 0 attestation/);
  const unverified = registry(multiArch, [{ bundle: { dsseEnvelope: { payload: statement } } }], 1);
  const r = await imageProvenance(() => unverified.sim.kit).run(ctxFor({ nibfin: { imageDigest: unverified.digest } }));
  match(r.reason, /gh attestation verify accepts the index .*no matching attestation/);
});

test('runFirstJob: pauseWhenShaped returns the labels and comments seen at shaped; without it shaped stays undefined', async () => {
  const sim = simulate(() => ({ labels: ['shaped'], comments: ['published'] }));
  const job = await runFirstJob(sim.kit, EXEC, {
    title: 't',
    file: 'f',
    deadlineMs: 60_000,
    stage: 'Shape',
    pauseWhenShaped: true,
  });
  deepEqual(job.shaped?.labels, ['scope', 'shaped']);
  deepEqual(
    job.shaped?.comments?.map((x) => x.body),
    ['published'],
  );
  equal(job.shaped?.commentsError, undefined);
  equal(typeof job.shaped?.at, 'number');
  const plain = await runFirstJob(sim.kit, PEER, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(plain.shaped, undefined);
});

test('runFirstJob: pause and pauseWhenShaped cannot be combined, and nothing is opened', async () => {
  const sim = simulate(() => ({}));
  await rejects(
    runFirstJob(sim.kit, EXEC, {
      title: 't',
      file: 'f',
      deadlineMs: 1000,
      stage: 'Shape',
      pause: true,
      pauseWhenShaped: true,
    }),
    /pause and pauseWhenShaped cannot be combined/,
  );
  equal(sim.repo(EXEC).issues.length, 0);
});

test('runFirstJob: the Job comes from its start event and its log from the host, also when the container was gone before inspection', async () => {
  for (const gone of [false, true]) {
    const sim = simulate(() => ({ gone, log: 'from the host\n' }));
    const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
    const [own] = [...sim.jobs.values()];
    // The route container of the Issue started first and is not the first Job.
    equal(sim.nibfin.containers[0]?.stage, 'route');
    deepEqual(job.job, { id: own?.id, repo: EXEC, issue: 1001, stage: 'shape' });
    equal(job.projection === undefined, gone);
    equal(job.log?.text, 'from the host\n');
    equal(job.log?.job.result, 'success');
    equal(job.log?.job.exitCode, 0);
    equal(job.logError, undefined);
    // Without onRun no commit is read.
    equal(sim.calls.some((c) => c.argv.includes('rev-parse')), false);
  }
});

test('runFirstJob: a container whose labels name no job gives a logError naming the container, and no log', async () => {
  const sim = simulate(() => ({ unlabelled: true }));
  const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(job.job, undefined);
  equal(job.log, undefined);
  equal(job.logError, 'the labels of the Job container 101 name no job id, so its host log is not reachable');
});

test('runFirstJob: a host log that cannot be read gives a logError naming the command', async () => {
  const sim = simulate(() => ({}));
  sim.nibfin.logs.set = () => sim.nibfin.logs;
  const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(job.log, undefined);
  match(job.logError ?? '', /^podman exec nibfin-host-1-e2e nibfin host log \S+ exited 1: nibfin host log: no log of job /);
});
