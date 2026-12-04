import { createHash } from 'node:crypto';
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CASES, configRejections, names } from '../../scenarios/config-rejections.ts';
import { hostMemoryCheck } from '../../scenarios/host-memory-check.ts';
import { imageProvenance } from '../../scenarios/image-provenance.ts';
import { OVERRIDE_MARKER } from '../../scenarios/lib/files.ts';
import { runFirstJob } from '../../scenarios/lib/single.ts';
import type { JobPin } from '../../scenarios/lib/single.ts';
import { firstSession, modelChoice, shapeProbeLine } from '../../scenarios/model-choice.ts';
import { createGitHub } from '../../src/host/github.ts';
import { EXEC, PEER } from './kit.ts';
import { ctxFor, simulate } from './sim.ts';
import type { JobPlan } from './sim.ts';

const init = (model: string) =>
  `2026-11-26T00:00:01Z {"type":"system","subtype":"init","model":"${model}","mcp_servers":[]}`;
const ALL_NAMES = [...new Set(['.nibfin.json', ...CASES.flatMap((k) => k.names)])].join(', ');

test('config-rejections: every case passes when Nibfin rejects it with pending and a comment naming the item', async () => {
  const sim = simulate(() => ({
    labels: ['pending'],
    comments: [`CONFIG_INVALID: .nibfin.json is not valid: ${ALL_NAMES}. Fix it, then remove pending.`],
    log: '2026-11-26T00:00:00Z CONFIG_INVALID\n',
  }));
  const out = await configRejections(() => sim.kit).run(ctxFor());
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
  equal(names('see .nibfin.json.bak', '.nibfin.json'), true);
});

test('config-rejections: a comment listing only the valid role names does not name the wrong one', async () => {
  let n = 0;
  const sim = simulate(() =>
    n++ === 1
      ? { labels: ['pending'], comments: ['.nibfin.json: valid skills are accept, deliver, scope, shape'] }
      : { labels: ['pending'], comments: [`.nibfin.json ${ALL_NAMES}`] },
  );
  const out = await configRejections(() => sim.kit).run(ctxFor());
  match(out.reason, /R7\.5: wrong role name: the comment names .* \(observed: missing shap; read 1 comment: .*; read 300 s after the stage Job was seen completed \(waited up to 300 s\)\)/);
});

test('config-rejections: a case whose comment misses an item, or where an agent ran, fails naming the case', async () => {
  let n = 0;
  const sim = simulate(() => {
    const i = n++;
    if (i === 1) return { labels: ['pending'], comments: ['.nibfin.json: unknown skill shap'], log: '' };
    if (i === 5) return { labels: ['shaped'], comments: [`.nibfin.json ${ALL_NAMES}`], log: init('claude-opus-4-5') };
    // A scripted agent prints no CLI init event; its Shape comment still shows it ran (R8.26).
    if (i === 6)
      return { labels: ['pending'], comments: [`<!-- nibfin:shape-blocked -->\n.nibfin.json ${ALL_NAMES}`], log: '' };
    return { labels: ['pending'], comments: [`.nibfin.json ${ALL_NAMES}`], log: '' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R7\.5: wrong role name: the comment names .* \(observed: missing accept, deliver, scope, shape; read 1 comment: /);
  match(out.reason, /R7\.4: removed allowedDomains: the Issue gets pending \(observed: labels: scope, shaped; read 0 s after the stage Job was seen completed \(waited up to 300 s\)\)/);
  match(out.reason, /R7\.4: removed allowedDomains: no agent ran \(observed: an agent ran: the Issue got shaped\)/);
  match(
    out.reason,
    /R7\.10: removed writerBackend: no agent ran \(observed: an agent ran: the Issue has a Shape comment \(marker shape-blocked\)\)/,
  );
  equal(/R7\.1:/.test(out.reason), false);
});

const caseIndex = (name: string) => CASES.findIndex((k) => k.name === name);
const R77 = CASES.flatMap((k, i) => (k.rule === 'R7.7' ? [i] : []));

test('config-rejections: an R7.7 case passes when its comment names only the rejected path, not .nibfin.json', async () => {
  equal(R77.length, 3);
  let n = 0;
  const sim = simulate(() => {
    const i = n++;
    if (R77.includes(i))
      return {
        labels: ['pending'],
        comments: [`CONFIG_INVALID: skill path ${CASES[i]?.names.join(', ')} was rejected.`],
        log: '2026-11-26T00:00:00Z CONFIG_INVALID\n',
      };
    return { labels: ['pending'], comments: [`.nibfin.json ${ALL_NAMES}`], log: '' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
});

test('config-rejections: an R7.7 case whose comment names .nibfin.json but not its path fails naming the path', async () => {
  const target = caseIndex('path outside the workspace');
  let n = 0;
  const sim = simulate(() => {
    const i = n++;
    if (i === target)
      return { labels: ['pending'], comments: ['CONFIG_INVALID: .nibfin.json has an invalid skill path'], log: '' };
    return { labels: ['pending'], comments: [`.nibfin.json ${ALL_NAMES}`], log: '' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /R7\.7: path outside the workspace: the comment names \.\.\/outside\.md \(observed: missing \.\.\/outside\.md; read 1 comment: /,
  );
  equal(/R7\.7: (symlink escape|missing file)/.test(out.reason), false);
});

test('config-rejections: a non-R7.7 case whose comment lacks .nibfin.json still fails', async () => {
  const syntax = caseIndex('JSON syntax error');
  const domains = caseIndex('removed allowedDomains');
  let n = 0;
  const sim = simulate(() => {
    const i = n++;
    if (i === syntax)
      return { labels: ['pending'], comments: ['CONFIG_INVALID: unexpected end of JSON input'], log: '' };
    if (i === domains)
      return { labels: ['pending'], comments: ['CONFIG_INVALID: allowedDomains was removed'], log: '' };
    return { labels: ['pending'], comments: [`.nibfin.json ${ALL_NAMES}`], log: '' };
  });
  const out = await configRejections(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R7\.2: JSON syntax error: the comment names \.nibfin\.json \(observed: missing \.nibfin\.json; read 1 comment: /);
  match(
    out.reason,
    /R7\.4: removed allowedDomains: the comment names \.nibfin\.json, allowedDomains \(observed: missing \.nibfin\.json; read 1 comment: /,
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
  const sim = simulate(() => {
    const i = n++;
    const m = MODELS.find((x) => caseIndex(x.name) === i);
    return { labels: ['pending'], comments: [m ? comment(m) : `.nibfin.json ${ALL_NAMES}`], log: '' };
  });
  return configRejections(() => sim.kit).run(ctxFor());
}

test('config-rejections: the R7.13 cases pass when the comment names the wrong provider or item, without the valid names', async () => {
  deepEqual(
    CASES.filter((k) => k.rule === 'R7.13').map((k) => k.name),
    MODELS.map((m) => m.name),
  );
  const out = await withModelsComments((m) => `CONFIG_INVALID: .nibfin.json is invalid:\n${m.line}`);
  equal(out.status, 'passed', out.reason);
  for (const m of MODELS) ok(out.reason.includes(`R7.13: ${m.name}: the comment names .nibfin.json, ${m.wrong}`), out.reason);
});

for (const [what, comment] of [
  ['only models', 'CONFIG_INVALID: .nibfin.json is invalid: $.models: unknown key'],
  ['only the correct spellings', 'CONFIG_INVALID: .nibfin.json is invalid: models takes claude and deliver'],
] as const)
  test(`config-rejections: an R7.13 case whose comment names ${what} fails naming the missing name and the comment`, async () => {
    const out = await withModelsComments(() => comment);
    equal(out.status, 'failed');
    for (const m of MODELS)
      ok(
        out.reason.includes(
          `R7.13: ${m.name}: the comment names .nibfin.json, ${m.wrong} (observed: missing ${m.wrong}; read 1 comment: #1 no marker "${comment}"; read 300 s after`,
        ),
        out.reason,
      );
  });

test('host-memory-check: a token in the comment is not printed in the passed result', async () => {
  const sim = simulate(() => ({
    memory: 0,
    labels: ['pending'],
    comments: ['HOST_MEMORY_INSUFFICIENT: 1024g memory needed; claude-token-value; remove pending.'],
    log: 'checking memory\n',
  }));
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(out.reason.includes('claude-token-value'), false);
  match(out.reason, /HOST_MEMORY_INSUFFICIENT: 1024g memory needed; \[secret value removed by nibfin-e2e\]/);
});

const MEMORY_SHORT = () => ({
  memory: 0,
  labels: ['pending'],
  comments: [
    'HOST_MEMORY_INSUFFICIENT: the host has 7 GiB free memory, 1024g is needed. Free memory, then remove pending.',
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

const MEMORY_LIMITS = { enabled: false, memory: '1024g' };

test('host-memory-check: limits off, pending and a memory comment pass; an agent run fails; the limits are restored', async () => {
  let atJob: unknown;
  const good = simulate(() => ({ ...MEMORY_SHORT(), during: () => (atJob = good.nibfin.restarts.at(-1)?.limits) }));
  const before = good.nibfin.settings();
  const out = await hostMemoryCheck(() => good.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(atJob, MEMORY_LIMITS, 'the limits nibfin-host had loaded when the Job ran');
  deepEqual(good.nibfin.restarts.map((s) => s.limits), [MEMORY_LIMITS, undefined]);
  deepEqual(good.nibfin.settings(), before);
  equal(good.fake.writes.some((w) => w.includes('/actions/variables')), false);

  const bad = simulate(() => ({ memory: 3e9, labels: ['shaped'], comments: [] }));
  bad.nibfin.install({ scripted: 2 }, { limits: { enabled: true, pids: 100 } });
  const failed = await hostMemoryCheck(() => bad.kit).run(ctxFor());
  equal(failed.status, 'failed');
  match(failed.reason, /R6\.3: with limits off the container has no memory or CPU limit/);
  match(failed.reason, /R6\.3: the Issue gets pending/);
  match(failed.reason, /R6\.3: no agent ran/);
  deepEqual(bad.nibfin.restarts.map((s) => s.limits), [{ ...MEMORY_LIMITS, pids: 100 }, { enabled: true, pids: 100 }]);
});

test('host-memory-check: on Windows the limits are set and restored inside the podman machine VM', async () => {
  const sim = simulate(MEMORY_SHORT, {
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[2] !== 'ssh') return undefined;
      const script = argv[4] as string;
      const written = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(script)?.[1];
      if (written) writeFileSync(sim.nibfin.file, Buffer.from(written, 'base64'));
      else if (script.includes('systemctl')) sim.nibfin.respond(['systemctl', '--user', 'restart', 'nibfin-host-1.service']);
      else return { stdout: `nibfin-e2e-settings ${readFileSync(sim.nibfin.file).toString('base64')}\n` };
      return {};
    },
  });
  sim.kit.platform = 'windows';
  sim.nibfin.install({ scripted: 2 }, { limits: { enabled: false } });
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(sim.nibfin.restarts.map((s) => s.limits), [MEMORY_LIMITS, { enabled: false }]);
  equal(sim.calls.some((c) => c.argv[0] === 'systemctl'), false);
});

test('host-memory-check: a throw in the body still closes the Issue, then restores the limits, and reports the original error', async () => {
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
  deepEqual(sim.nibfin.restarts.map((s) => s.limits), [MEMORY_LIMITS, undefined]);
});

test('host-memory-check: a failed restore fails the pass as run state', async () => {
  let restarts = 0;
  const sim = simulate(MEMORY_SHORT, {
    respond: (argv) => (argv[0] === 'systemctl' && ++restarts === 2 ? { code: 5, stderr: 'Unit not found' } : undefined),
  });
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  deepEqual([out.status, out.reason], [
    'failed',
    "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1.service exited 5: Unit not found",
  ]);
});

const probe = (...lines: string[]) => '```e2e-probe\n' + lines.join('\n') + '\n```';
const DEFAULT_PROBE = probe('marker=e2e-override-299', 'first_instruction_line=' + OVERRIDE_MARKER);

const session = (model: string) => `cloning\n[agent] session started: 5d1c (${model})\n[agent] working\n`;

/**
 * `execComments`: the execution fixture's comments at publish time. `later`: runs on the first
 * job-log fetch of each repo, which comes after runFirstJob captured what it saw at shaped.
 * `failRestart`: the number of the nibfin-host restart that fails.
 */
function modelSim(
  opts: {
    failRestart?: number;
    runners?: number;
    execLog?: string;
    peerLog?: string;
    peerLabels?: string[];
    execComments?: string[];
    later?: (repo: string) => void;
  } = {},
) {
  let restarts = 0;
  /** Each fixture's labels while its Shape Job runs, before it publishes. */
  const labelsDuringShape = new Map<string, string[]>();
  /** The claude setting nibfin-host had loaded, and the Repository variable, while each Job ran. */
  const atJob = new Map<string, unknown>();
  const during = (repo: string) => () => {
    labelsDuringShape.set(repo, [...(sim.repo(repo).issues[0]?.labels ?? [])]);
    atJob.set(repo, [sim.nibfin.restarts.at(-1)?.providers.claude, sim.repo(repo).variableValues.get('NIBFIN_MODEL')]);
  };
  const sim = simulate(
    (repo) =>
      repo === EXEC
        ? {
            log: opts.execLog ?? session('claude-sonnet-4-5'),
            comments: opts.execComments ?? [DEFAULT_PROBE],
            labels: ['shaped'],
            during: during(repo),
          }
        : { log: opts.peerLog ?? session('claude-opus-4-5'), labels: opts.peerLabels ?? ['shaped'], during: during(repo) },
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
    const done = new Set<string>();
    sim.kit.exec = async (argv, o) => {
      const repo = argv.includes('log') ? [...sim.jobs.values()].find((j) => j.id === argv.at(-1))?.repo : undefined;
      if (repo && !done.has(repo)) {
        done.add(repo);
        later(repo);
      }
      return inner(argv, o);
    };
  }
  /** Nothing of the scenario is left: the settings, the Issues and the library variable. */
  const restored = () => {
    deepEqual(sim.nibfin.settings(), before);
    for (const r of [EXEC, PEER]) {
      deepEqual(sim.repo(r).variables, []);
      equal(sim.repo(r).issues.every((i) => i.state === 'closed'), true);
    }
  };
  return { sim, before, restored, atJob, labelsDuringShape };
}

for (const runners of [2, 4])
  test(`model-choice: passes with two Jobs under two settings one after the other, on a host with ${runners} slots`, async () => {
    const { sim, before, restored, atJob, labelsDuringShape } = modelSim({ runners });
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'passed', out.reason);
    match(out.reason, /R6\.26: [^;]*\(claude-sonnet-4-5\); R6\.27: [^;]*\(claude-opus-4-5\); R6\.28: [^;]*\(claude-sonnet-4-5, claude-opus-4-5\)/);
    // No pause while the Shape can still read it; pause only after the Shape was published.
    deepEqual([labelsDuringShape.get(EXEC), labelsDuringShape.get(PEER)], [['scope'], ['scope']]);
    for (const r of [EXEC, PEER]) equal(sim.repo(r).issues[0]?.labels?.includes('pause'), true);
    // Every slot runs on Claude (R8.27), first with the model, then without one, and then as before.
    deepEqual(sim.nibfin.restarts.map((s) => s.providers), [
      { scripted: { slots: 0 }, claude: { slots: runners, model: 'sonnet' } },
      { scripted: { slots: 0 }, claude: { slots: runners } },
      before.providers,
    ]);
    deepEqual(atJob.get(EXEC), [{ slots: runners, model: 'sonnet' }, 'haiku']);
    deepEqual(atJob.get(PEER), [{ slots: runners }, 'haiku']);
    deepEqual(
      sim.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.slice(2).join(' ')),
      Array(3).fill('restart nibfin-host-1.service'),
    );
    restored();
  });

test('model-choice: a Haiku model fails R6.28 and the rule of its Job', async () => {
  const { sim, restored } = modelSim({ peerLog: session('claude-haiku-4-5') });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /^R6\.27: [^;]*\(observed: claude-haiku-4-5\); R6\.28: [^;]*\(observed: claude-sonnet-4-5, claude-haiku-4-5\)$/);
  restored();
});

test('model-choice: a log without a session line, or without a model in it, fails naming which', async () => {
  const { sim } = modelSim({ execLog: '[agent] session started: 5d1c\n', peerLog: 'no agent output\n' });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /R6\.26: [^;]*\(observed: the session line names no model\)/);
  match(out.reason, /R6\.27: [^;]*\(observed: the Job log has no session line\)/);
  match(out.reason, /R6\.28: /);
  match(out.reason, /R7\.2: [^;]*\(observed: the Job log has no session line; labels when shaped was observed: scope, shaped/);
});

test('model-choice: a log that cannot be read fails naming its error', async () => {
  const { sim, restored } = modelSim({
    later: (repo) => {
      if (repo === PEER) sim.nibfin.logs.clear();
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
  const { sim } = modelSim({
    later: (repo) => {
      const issue = sim.repo(repo).issues[0];
      if (repo === PEER && issue) issue.labels = (issue.labels ?? []).filter((l) => l !== 'shaped');
    },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(sim.repo(PEER).issues[0]?.labels?.includes('shaped'), false);
});

const SHAPE = (p: string) => `<!-- nibfin:shape -->\n## Goal\n\n${p}`;

test('model-choice: R7.6 reads the Shape comment captured at shaped, not a later probe comment', async () => {
  const { sim } = modelSim({
    execComments: ['an earlier note', SHAPE(DEFAULT_PROBE)],
    later: (repo) => {
      if (repo === EXEC)
        sim
          .repo(repo)
          .issues[0]?.comments?.push(
            probe('first_instruction_line=other'),
            SHAPE(probe('first_instruction_line=later')),
          );
    },
  });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  equal(sim.repo(EXEC).issues[0]?.comments?.length, 4);
});

for (const [name, execComments, expected] of [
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
    const { sim } = modelSim({ execComments: [...execComments] });
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'failed');
    match(out.reason, expected);
    equal(/R7\.2|R6\.28/.test(out.reason), false, out.reason);
  });
}

test('model-choice: R7.6 quotes a wrong first line up to its bound, with secrets removed', async () => {
  const secret = 'sandbox-token-value';
  const long = `You are ${secret} ${'x'.repeat(300)}`;
  const { sim } = modelSim({ execComments: [SHAPE(probe('first_instruction_line=' + long))] });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  const m = /first_instruction_line in the Shape comment is "([^"]*)"/.exec(out.reason);
  ok(m, out.reason);
  equal((m[1] ?? '').length, 120);
  equal(out.reason.includes(secret), false);
  match(m[1] ?? '', /^You are \[secret value removed by nibfin-e2e\] x+$/);
});

test('model-choice: a Shape Job that ends without shaped fails fast naming it, and the settings are still restored', async () => {
  const { sim, restored } = modelSim({ peerLabels: [] });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /the Shape Job of o\/peer#\d+ ended and no shaped followed within 300 s; o\/peer#\d+ labels \[scope\]; latest comment: none/,
  );
  equal(/timed out/.test(out.reason), false);
  restored();
  equal(sim.repo(PEER).issues[0]?.labels?.includes('pause'), false);
  for (const r of [EXEC, PEER]) equal(sim.repo(r).issues[0]?.state, 'closed');
});

test('model-choice: a Shape that ends with pending fails at once naming it', async () => {
  const { sim, restored } = modelSim({ peerLabels: ['pending'] });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /the Shape of o\/peer#\d+ ended with pending; o\/peer#\d+ labels \[scope, pending\]/);
  restored();
  for (const r of [EXEC, PEER]) equal(sim.repo(r).issues[0]?.state, 'closed');
});

test('model-choice: a failed restore fails the scenario as run state, and the variable is still removed', async () => {
  const { sim } = modelSim({ failRestart: 3 });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  deepEqual([out.status, out.reason], [
    'failed',
    "run state: restoring nibfin-host's settings failed: systemctl --user restart nibfin-host-1.service exited 1: Unit not found",
  ]);
  for (const r of [EXEC, PEER]) deepEqual(sim.repo(r).variables, []);
});

test('model-choice: a variable that cannot be removed fails the scenario beside its own failure', async () => {
  for (const peerLabels of [['shaped'], ['pending']]) {
    const { sim } = modelSim({ peerLabels });
    intercept(sim, (path, method) =>
      method === 'DELETE' && path === `/repos/${EXEC}/actions/variables/NIBFIN_MODEL` ? new Response(null, { status: 204 }) : undefined,
    );
    const out = await modelChoice(() => sim.kit).run(ctxFor());
    equal(out.status, 'failed');
    match(out.reason, /removing the library variables failed: o\/exec: variables read back wrong: NIBFIN_MODEL is "haiku", expected null$/);
    equal(out.reason.startsWith('the Shape of o/peer'), peerLabels[0] === 'pending', out.reason);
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
  match(job.logError ?? '', /^podman exec nibfin-host-1 nibfin host log \S+ exited 1: nibfin host log: no log of job /);
});

test('runFirstJob: onRun is called once with the commit of the checkout, or with why it could not be read', async () => {
  const pin = async (plan: JobPlan) => {
    const sim = simulate(() => plan);
    const pins: JobPin[] = [];
    const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape', onRun: (p) => pins.push(p) });
    equal(pins.length, 1);
    equal(pins[0]?.job?.id, [...sim.jobs.values()][0]?.id);
    equal(job.commit, pins[0]?.commit);
    return pins[0] as JobPin;
  };
  equal((await pin({ commit: 'a'.repeat(40) })).commit, 'a'.repeat(40));
  const gone = await pin({ commitGone: true });
  equal(gone.commit, undefined);
  match(gone.error ?? '', /^the commit of the Job could not be read: podman exec 101 git -C \/workspace rev-parse HEAD exited 125: .*no such container/);
  const malformed = await pin({ commit: `${'a'.repeat(40)}\nghs_secret` });
  equal(malformed.commit, undefined);
  equal(malformed.error, 'the commit of the Job could not be read: podman exec 101 git -C /workspace rev-parse HEAD did not print a 40-digit commit id');
});
