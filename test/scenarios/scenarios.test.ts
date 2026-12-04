import { createHash } from 'node:crypto';
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CASES, configRejections, names } from '../../scenarios/config-rejections.ts';
import { hostMemoryCheck } from '../../scenarios/host-memory-check.ts';
import { imageProvenance } from '../../scenarios/image-provenance.ts';
import { OVERRIDE_MARKER } from '../../scenarios/lib/files.ts';
import { runFirstJob } from '../../scenarios/lib/single.ts';
import { modelChoice } from '../../scenarios/model-choice.ts';
import { createGitHub } from '../../src/host/github.ts';
import { EXEC, PEER } from './kit.ts';
import { ctxFor, iso, simulate } from './sim.ts';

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

/** Variables `init` owns, which host-memory-check must keep. */
function withInitVariable(sim: ReturnType<typeof simulate>) {
  const r = sim.repo(EXEC);
  r.variables.push('NIBFIN_INIT_OWNED');
  r.variableValues.set('NIBFIN_INIT_OWNED', 'kept');
}

/** Replaces the kit's GitHub client with one whose requests `answer` may intercept. */
function intercept(sim: ReturnType<typeof simulate>, answer: (path: string, method: string) => Response | undefined) {
  const inner = sim.kit.fetch;
  sim.kit.github = createGitHub(
    () => 'tok',
    async (input, init) => answer(new URL(String(input)).pathname, init?.method ?? 'GET') ?? inner(input, init),
  );
}

const DELETE_IGNORED = (path: string, method: string) =>
  method === 'DELETE' && path.startsWith(`/repos/${EXEC}/actions/variables/`) ? new Response(null, { status: 204 }) : undefined;

test('host-memory-check: limits off, pending and a memory comment pass; an agent run fails', async () => {
  const good = simulate(MEMORY_SHORT);
  withInitVariable(good);
  const out = await hostMemoryCheck(() => good.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  deepEqual(good.repo(EXEC).variables.sort(), ['NIBFIN_INIT_OWNED']);
  equal(good.repo(EXEC).variableValues.get('NIBFIN_INIT_OWNED'), 'kept');
  ok(good.fake.writes.includes(`DELETE /repos/${EXEC}/actions/variables/NIBFIN_MEMORY`));

  const bad = simulate(() => ({ memory: 3e9, labels: ['shaped'], comments: [], log: init('claude-opus-4-5') }));
  const failed = await hostMemoryCheck(() => bad.kit).run(ctxFor());
  equal(failed.status, 'failed');
  match(failed.reason, /R6\.3: with limits off the container has no memory or CPU limit/);
  match(failed.reason, /R6\.3: the Issue gets pending/);
  match(failed.reason, /R6\.3: no agent ran/);
  deepEqual(bad.repo(EXEC).variables, []);
});

test('host-memory-check: a throw in the body still removes the library variables and reports the original error', async () => {
  const sim = simulate(MEMORY_SHORT);
  withInitVariable(sim);
  intercept(sim, (path) =>
    /^\/repos\/o\/exec\/issues\/\d+\/comments$/.test(path)
      ? new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 })
      : undefined,
  );
  await rejects(hostMemoryCheck(() => sim.kit).run(ctxFor()), (e: Error) => {
    match(e.message, /500/);
    equal(e.message.includes('library variables'), false);
    return true;
  });
  deepEqual(sim.repo(EXEC).variables, ['NIBFIN_INIT_OWNED']);
  equal(
    sim.repo(EXEC).issues.every((i) => i.state === 'closed'),
    true,
  );
});

test('host-memory-check: a removal that does not read back fails the pass, naming the repository and each variable', async () => {
  const sim = simulate(MEMORY_SHORT);
  intercept(sim, DELETE_IGNORED);
  const out = await hostMemoryCheck(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /^removing the execution sandbox's library variables failed: o\/exec: variables read back wrong:/);
  match(out.reason, /NIBFIN_CONTAINER_LIMITS is "off", expected null/);
  match(out.reason, /NIBFIN_MEMORY is "1024g", expected null/);
});

test('host-memory-check: a failed removal is added after the body failure, and after a body throw', async () => {
  const bad = simulate(() => ({ memory: 3e9, labels: ['shaped'], comments: [], log: init('claude-opus-4-5') }));
  intercept(bad, DELETE_IGNORED);
  const failed = await hostMemoryCheck(() => bad.kit).run(ctxFor());
  equal(failed.status, 'failed');
  match(failed.reason, /^.*R6\.3: the Issue gets pending.*; removing the execution sandbox's library variables failed: o\/exec: .*NIBFIN_MEMORY is "1024g"/);

  const thrown = simulate(MEMORY_SHORT);
  intercept(thrown, (path, method) =>
    /^\/repos\/o\/exec\/issues\/\d+\/comments$/.test(path)
      ? new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 })
      : DELETE_IGNORED(path, method),
  );
  await rejects(hostMemoryCheck(() => thrown.kit).run(ctxFor()), (e: Error) => {
    match(e.message, /500.*; removing the execution sandbox's library variables failed: o\/exec: .*NIBFIN_CONTAINER_LIMITS is "off"/s);
    ok(e.cause instanceof Error);
    equal((e.cause as Error).message.includes('library variables'), false);
    return true;
  });
});

const probe = (...lines: string[]) => '```e2e-probe\n' + lines.join('\n') + '\n```';
const DEFAULT_PROBE = probe('marker=e2e-override-299', 'first_instruction_line=' + OVERRIDE_MARKER);

/**
 * `execComments`: the execution fixture's comments at publish time. `later`: runs on the first
 * job-log fetch of each repo, which comes after runFirstJob captured what it saw at shaped.
 */
/** A compared Runner's .env as provisioning leaves it: on the scripted provider (R8.27). */
const SCRIPTED_ENV = 'LANG=C.UTF-8\nNIBFIN_PROVIDER=scripted\n';

function modelSim(
  opts: {
    sameRunner?: boolean;
    failRestore?: boolean;
    /** Runners on the host (two unless given); `failStart` makes starting a stopped slot fail. */
    runners?: number;
    failStart?: boolean;
    peerLabels?: string[];
    execComments?: string[];
    later?: (repo: string) => void;
  } = {},
) {
  const envOf = (slot: string) => join(sim.kit.env.XDG_DATA_HOME ?? '', 'nibfin', 'runners', slot, '.env');
  let restarts = 0;
  const units = new Map<string, string>();
  /** claude-1's .env and nibfin-host's slots at each restart. */
  const atRestart: { env: string; slots: Record<string, number> }[] = [];
  /** Each fixture's labels while its Shape Job runs, before it publishes. */
  const labelsDuringShape = new Map<string, string[]>();
  const during = (repo: string) => () => labelsDuringShape.set(repo, [...(sim.repo(repo).issues[0]?.labels ?? [])]);
  const sim = simulate(
    (repo) =>
      repo === EXEC
        ? {
            runner: 'myhost-1a2b3c4d-claude-1',
            log: init('claude-sonnet-4-5'),
            comments: opts.execComments ?? [DEFAULT_PROBE],
            labels: ['shaped'],
            during: during(repo),
          }
        : {
            runner: `myhost-1a2b3c4d-claude-${opts.sameRunner ? 1 : 2}`,
            log: init('claude-opus-4-5'),
            labels: opts.peerLabels ?? ['shaped'],
            during: during(repo),
          },
    {
      runners: opts.runners,
      respond: (argv) => {
        if (argv[0] !== 'systemctl') return undefined;
        const unit = argv.at(-1) ?? '';
        if (argv[2] === 'stop' || argv[2] === 'start') {
          if (argv[2] === 'start' && opts.failStart) return { code: 1, stderr: 'Unit failed to start' };
          units.set(unit, argv[2] === 'stop' ? 'inactive' : 'active');
          return {};
        }
        if (argv[2] === 'is-active') return { stdout: `${units.get(unit) ?? 'active'}\n` };
        atRestart.push({ env: readFileSync(envOf('claude-1'), 'utf8'), slots: sim.nibfin.slots() });
        // The first restart puts the slots on Claude; the second is the restore's.
        return ++restarts === 2 && opts.failRestore ? { code: 1, stderr: 'Unit not found' } : undefined;
      },
    },
  );
  for (let i = 1; i <= (opts.runners ?? 2); i++) {
    mkdirSync(dirname(envOf(`claude-${i}`)), { recursive: true });
    writeFileSync(envOf(`claude-${i}`), SCRIPTED_ENV);
  }
  if (opts.later) {
    const later = opts.later;
    const inner = sim.kit.fetch;
    const done = new Set<string>();
    const wrapped: typeof fetch = async (input, init) => {
      const m = /\/actions\/jobs\/(\d+)\/logs$/.exec(new URL(String(input)).pathname);
      const repo = m ? sim.runs.get(m[1] as string)?.repo : undefined;
      if (repo && !done.has(repo)) {
        done.add(repo);
        later(repo);
      }
      return inner(input, init);
    };
    sim.kit.fetch = wrapped;
    sim.kit.github = createGitHub(() => 'tok', wrapped);
  }
  return { sim, envFile: envOf('claude-1'), atRestart, labelsDuringShape };
}

test('model-choice: the Runner .env model applies to that Runner only, the default is Opus, and the Runner is restored', async () => {
  const { sim, envFile, atRestart, labelsDuringShape } = modelSim();
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  // No pause while the Shape can still read it; pause only after the Shape was published.
  deepEqual([labelsDuringShape.get(EXEC), labelsDuringShape.get(PEER)], [['scope'], ['scope']]);
  // The slots run the Jobs on Claude (R8.27), claude-1 with its model, and go back to scripted.
  deepEqual(atRestart, [
    { env: `${SCRIPTED_ENV}NIBFIN_MODEL=sonnet\n`, slots: { scripted: 0, claude: 2 } },
    { env: SCRIPTED_ENV, slots: { scripted: 2, claude: 0 } },
  ]);
  equal(readFileSync(envFile, 'utf8'), SCRIPTED_ENV);
  equal(sim.repo(EXEC).variableValues.get('NIBFIN_MODEL'), 'haiku');
  equal(sim.repo(PEER).variableValues.get('NIBFIN_MODEL'), 'haiku');
  for (const r of [EXEC, PEER]) {
    const issue = sim.repo(r).issues[0];
    deepEqual([issue?.state, issue?.labels?.includes('pause')], ['closed', true]);
  }
});

test('model-choice: with no marked Shape comment, R7.6 falls back to the latest probe comment and says so', async () => {
  const { sim } = modelSim();
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  match(
    out.reason,
    /R7\.6: [^;]*\(no Shape comment; fallback: comment #1 of 1, the latest with an e2e-probe block: first_instruction_line is the override marker\)/,
  );
  match(
    out.reason,
    /R7\.2: [^(]*\(log read; labels when shaped was observed: scope, shaped; labels now: scope, shaped, pause\)/,
  );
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
  match(
    out.reason,
    /R7\.2: [^(]*\(log read; labels when shaped was observed: scope, shaped; labels now: scope, pause\)/,
  );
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
  match(out.reason, /R7\.6: [^;]*\(the Shape comment: first_instruction_line is the override marker\)/);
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
    equal(/R7\.2|R6\.2[678]/.test(out.reason), false, out.reason);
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

test('model-choice: both Jobs on one Runner fail saying so, and the Runner is still restored', async () => {
  const { sim, envFile } = modelSim({ sameRunner: true });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /both Jobs landed on one Runner \(claude-1\)/);
  equal(readFileSync(envFile, 'utf8'), SCRIPTED_ENV);
});

test('model-choice: a Shape Job that ends without shaped fails fast naming it, and the Runner is still restored', async () => {
  const { sim, envFile } = modelSim({ peerLabels: [] });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /the Shape Job of o\/peer#\d+ ended and no shaped followed within 300 s; o\/peer#\d+ labels \[scope\]; latest comment: none/,
  );
  equal(/timed out/.test(out.reason), false);
  equal(readFileSync(envFile, 'utf8'), SCRIPTED_ENV);
  equal(sim.repo(PEER).issues[0]?.labels?.includes('pause'), false);
  for (const r of [EXEC, PEER]) equal(sim.repo(r).issues[0]?.state, 'closed');
});

test('model-choice: a Shape that ends with pending fails at once naming it', async () => {
  const { sim, envFile } = modelSim({ peerLabels: ['pending'] });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(out.reason, /the Shape of o\/peer#\d+ ended with pending; o\/peer#\d+ labels \[scope, pending\]/);
  equal(readFileSync(envFile, 'utf8'), SCRIPTED_ENV);
  for (const r of [EXEC, PEER]) equal(sim.repo(r).issues[0]?.state, 'closed');
});

test('model-choice: on a host with four Runners, slots 3 and 4 are stopped while it runs and started again', async () => {
  const { sim } = modelSim({ runners: 4 });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'passed', out.reason);
  const systemctl = sim.calls
    .filter((c) => c.argv[0] === 'systemctl' && c.argv[2] !== 'show')
    .map((c) => c.argv.slice(2).join(' '));
  deepEqual(systemctl, [
    'stop nibfin-runner-claude-3.service',
    'stop nibfin-runner-claude-4.service',
    'is-active nibfin-runner-claude-3.service',
    'is-active nibfin-runner-claude-4.service',
    'restart nibfin-host-1.service',
    'restart nibfin-host-1.service',
    'start nibfin-runner-claude-3.service',
    'start nibfin-runner-claude-4.service',
    'is-active nibfin-runner-claude-3.service',
    'is-active nibfin-runner-claude-4.service',
  ]);
});

test('model-choice: a stopped slot that does not start again fails the scenario naming the unit', async () => {
  const { sim } = modelSim({ runners: 4, failStart: true });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /starting Runners claude-3, claude-4 again failed: systemctl --user start nibfin-runner-claude-3\.service exited 1: Unit failed to start/,
  );
});

test('model-choice: on a host with two Runners, no slot is stopped', async () => {
  const { sim } = modelSim();
  equal((await modelChoice(() => sim.kit).run(ctxFor())).status, 'passed');
  equal(
    sim.calls.some((c) => c.argv[0] === 'systemctl' && c.argv[2] !== 'restart' && c.argv[2] !== 'show'),
    false,
  );
});

test('model-choice: a failed restore fails the scenario', async () => {
  const { sim } = modelSim({ failRestore: true });
  const out = await modelChoice(() => sim.kit).run(ctxFor());
  equal(out.status, 'failed');
  match(
    out.reason,
    /restoring Runners claude-1, claude-2 \(no NIBFIN_MODEL, NIBFIN_PROVIDER=scripted\) failed: systemctl --user restart nibfin-host-1\.service exited 1: Unit not found/,
  );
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

test('runFirstJob: with the projection present the run comes from the container and no runs listing is read', async () => {
  const sim = simulate(() => ({ log: 'from the container\n' }));
  const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(job.run?.from, 'container');
  equal(job.run?.id, job.projection?.runId);
  equal(job.run?.repo, 'o/exec');
  equal(job.log?.text, 'from the container\n');
  equal(job.logError, undefined);
  equal(sim.runListings(), 0);
});

test('runFirstJob: when the container was gone before inspection the oldest stage run of the Issue is found from its runs and its log read', async () => {
  const sim = simulate(() => ({ gone: true, log: 'from the runs\n' }));
  // Decoys: another Issue, another repository, and this Issue's route and finish runs; a later shape run is not the first Job's.
  const decoys = (n: number) => [
    { id: 7001, display_title: `Nibfin · ${EXEC}#${n + 1} · scope`, created_at: iso(0), head_sha: 'x' },
    { id: 7002, display_title: `Nibfin · ${PEER}#${n} · scope`, created_at: iso(0), head_sha: 'x' },
    { id: 7003, display_title: `Nibfin · ${EXEC}#${n} · route`, created_at: iso(0), head_sha: 'x' },
    { id: 7004, display_title: `Nibfin · ${EXEC}#${n} · finish`, created_at: iso(0), head_sha: 'x' },
    { id: 7005, display_title: `Nibfin · ${EXEC}#${n} · shape`, created_at: iso(3_600_000), head_sha: 'x' },
  ];
  sim.extraRuns.push(...decoys(1001));
  const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(job.issue, 1001);
  equal(job.projection, undefined);
  equal(job.run?.from, 'issue runs');
  equal(job.run?.id, [...sim.runs.keys()][0]);
  equal(job.log?.text, 'from the runs\n');
  equal(job.logError, undefined);
});

test('runFirstJob: a gone container whose Issue has no stage run of its own within the bound gives a logError naming the Issue', async () => {
  const sim = simulate(() => ({ gone: true, unlisted: true }));
  sim.extraRuns.push(
    { id: 7001, display_title: `Nibfin · ${EXEC}#1002 · scope`, created_at: iso(0), head_sha: 'x' },
    { id: 7002, display_title: `Nibfin · ${PEER}#1001 · scope`, created_at: iso(0), head_sha: 'x' },
    { id: 7003, display_title: `Nibfin · ${EXEC}#1001 · route`, created_at: iso(0), head_sha: 'x' },
    { id: 7004, display_title: `Nibfin · ${EXEC}#1001 · finish`, created_at: iso(0), head_sha: 'x' },
  );
  const job = await runFirstJob(sim.kit, EXEC, { title: 't', file: 'f', deadlineMs: 60_000, stage: 'Shape' });
  equal(job.run, undefined);
  equal(job.log, undefined);
  match(
    job.logError ?? '',
    /^the container was gone before it could be inspected, and its run could not be found from the Issue's runs: timed out after 300 s waiting for a stage run of o\/exec#1001 in o\/exec; runs seen: .*"Nibfin · o\/exec#1001 · route"/,
  );
});
