import { deepEqual, equal, rejects, throws } from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { indexPlatforms, predicateTypes } from '../../scenarios/image-provenance.ts';
import { Checks, excerpt, freeOfSecrets, redact, redactDeep } from '../../scenarios/lib/checks.ts';
import { containerHistory, parseEvent, project, watchJobContainers } from '../../scenarios/lib/containers.ts';
import { buildOutput, causeCodes, imageLine, initEvents, jobLog } from '../../scenarios/lib/joblog.ts';
import { PROBE_SCRIPT, parseProbe } from '../../scenarios/lib/probe.ts';
import { editRunnerEnv, runnerDir, withEnvLine } from '../../scenarios/lib/runner-env.ts';
import { createKit } from '../../scenarios/lib/kit.ts';
import { loginFacts } from '../../scenarios/lib/volume.ts';
import type { HostServices } from '../../src/host/services.ts';
import { EXEC, setup } from './kit.ts';
import { WORKER, eventLine, jobId } from './nibfin-host.ts';
import type { FakeContainer } from './nibfin-host.ts';
import { ctxFor } from './sim.ts';

const TOKEN = 'nibfin-token-value-123';

test('the inspect projection keeps only allowlisted fields and no environment value', () => {
  const raw = [
    {
      ImageName: 'ghcr.io/taco3064/nibfin@sha256:abc',
      HostConfig: { Memory: 3221225472, NanoCpus: 2e9, CpuQuota: 0, PidsLimit: 2048, Binds: ['x'] },
      Config: {
        Env: [
          'NIBFIN_GITHUB_TOKEN=' + TOKEN,
          'NIBFIN_RUN_ID=42',
          'NIBFIN_RUN_REPO=o/exec',
          'PATH=/bin',
          'ANTHROPIC_API_KEY=' + TOKEN,
          'CLAUDE_CODE_OAUTH_TOKEN=' + TOKEN,
        ],
      },
      Mounts: [
        {
          Type: 'volume',
          Name: 'nibfin-home-claude',
          Source: '/home/u/.local/share/containers/storage/volumes/nibfin-home-claude/_data',
          Destination: '/home/nibfin/.claude',
        },
        { Type: 'bind', Name: '', Source: '/home/u/work', Destination: '/workspace' },
      ],
    },
  ];
  const p = project(raw);
  deepEqual(p, {
    imageName: 'ghcr.io/taco3064/nibfin@sha256:abc',
    memory: 3221225472,
    nanoCpus: 2e9,
    cpuQuota: 0,
    pidsLimit: 2048,
    mounts: [
      {
        source: '/home/u/.local/share/containers/storage/volumes/nibfin-home-claude/_data',
        destination: '/home/nibfin/.claude',
        name: 'nibfin-home-claude',
        type: 'volume',
      },
      { source: '/home/u/work', destination: '/workspace', type: 'bind' },
    ],
    credentialEnv: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  });
  equal(JSON.stringify(p).includes(TOKEN), false);
  equal(project([]), undefined);
});

test('the events parser keeps start and died with their labels and time', () => {
  const c = { id: 'abc', repo: EXEC, issue: 9, job: jobId(1), stage: 'shape', provider: 'scripted', startedAt: 1000, endedAt: 2000 };
  const labels = { repo: EXEC, issue: 9, job: jobId(1), stage: 'shape', provider: 'scripted' };
  // A start event has no exit code, whatever the line says.
  deepEqual(parseEvent(eventLine('start', c, { ContainerExitCode: 0 })), { kind: 'start', id: 'abc', labels, at: 1000 });
  // 4.9.3 leaves the key out when the exit code is 0; 5.x and 6.x print it.
  deepEqual(parseEvent(eventLine('died', c)), { kind: 'died', id: 'abc', labels, at: 2000, exitCode: 0 });
  equal(eventLine('died', c).includes('ContainerExitCode'), false);
  equal(parseEvent(eventLine('died', c, { ContainerExitCode: 0, Time: undefined, time: 3, timeNano: 3_500_000_000 }))?.exitCode, 0);
  equal(parseEvent(eventLine('died', c, { Time: undefined, time: 3, timeNano: 3_500_000_000 }))?.at, 3500);
  equal(parseEvent(eventLine('died', { ...c, exitCode: 137 }))?.exitCode, 137);
  for (const code of ['0', null, 1.5])
    throws(
      () => parseEvent(eventLine('died', c, { ContainerExitCode: code })),
      new RegExp(`^Error: the died event of container abc has the exit code ${JSON.stringify(code)}, which is not an integer$`),
    );
  deepEqual(parseEvent('{"ID":"abc","Status":"start"}'), { kind: 'start', id: 'abc', labels: {} });
  equal(parseEvent('{"ID":"abc","Status":"create"}'), undefined);
  equal(parseEvent('not json'), undefined);
});

/** A Job container of `issue` in the execution sandbox; ids differ so prefixes never match another. */
const container = (id: string, issue: number, stage = 'shape'): FakeContainer => ({
  id, repo: EXEC, issue, job: jobId(issue), stage, startedAt: 1000, endedAt: 2000,
});

test('a watch inspects on start, keeps the projection, counts died events and fails at the deadline naming the stage', async () => {
  const inspectOut = JSON.stringify([{ ImageName: 'img', HostConfig: { Memory: 1 }, Config: { Env: ['GH_TOKEN=' + TOKEN] } }]);
  const h = setup({
    respond: (argv) => (argv[1] === 'container' && argv[2] === 'inspect' ? { stdout: inspectOut } : undefined),
  });
  const starts: number[] = [];
  const w = watchJobContainers(h.kit, EXEC, 9, (_e, i) => void starts.push(i));
  // Podman ORs repeated label filters, so only the repository is passed.
  deepEqual(h.events.argvs[0], [
    'podman', 'events', '--format', 'json', '--since', '10s',
    '--filter', 'type=container', '--filter', 'label=io.github.taco3064.nibfin.repo=o/exec',
  ]);
  const c1 = container('c1', 9);
  h.events.emit(eventLine('start', c1));
  const s = await w.started(1, 1000, 'Shape');
  equal((await w.projection(s.id))?.imageName, 'img');
  h.events.emit(eventLine('died', c1));
  await w.died(1, 1000, 'Shape');
  deepEqual(starts, [0]);
  await rejects(
    w.died(2, 20, 'the Deliver Job container of o/exec#9 to end'),
    /timed out after 0 s waiting for the Deliver Job container of o\/exec#9 to end/,
  );
  w.stop();
  await rejects(w.died(2, 1000, 'Review'), /the watch was stopped while waiting for Review/);
  equal(h.logs.join('\n').includes(TOKEN), false);
});

test('a watch of an Issue ignores other Issues and the route and finish containers; one of a repository counts them all', async () => {
  const h = setup();
  const mine = watchJobContainers(h.kit, EXEC, 9);
  const all = watchJobContainers(h.kit, EXEC);
  const list = [
    container('a1', 8),
    container('b1', 9, 'route'),
    { ...container('c1', 9), repo: 'o/peer' },
    container('d1', 9, 'shape'),
    container('e1', 9, 'finish'),
    container('f1', 9, 'repair'),
  ];
  for (const c of list) h.events.emit(eventLine('start', c));
  equal((await mine.started(2, 1000, 'two agent stages')).id, 'f1');
  equal((await all.started(5, 1000, 'every container')).id, 'f1');
  deepEqual(mine.events.map((e) => e.id), ['d1', 'f1']);
  deepEqual(all.events.map((e) => e.id), ['a1', 'b1', 'd1', 'e1', 'f1']);
  mine.stop();
  all.stop();
});

test('a died event with an unreadable exit code ends a watch with the reason, and makes a history read fail', async () => {
  const h = setup();
  const w = watchJobContainers(h.kit, EXEC, 9);
  const bad = eventLine('died', container('c1', 9), { ContainerExitCode: 'x' });
  h.events.emit(bad);
  await rejects(w.died(1, 1000, 'Shape'), /^Error: handling a container event failed: the died event of container c1 has the exit code "x", which is not an integer while waiting for Shape$/);
  w.stop();
  await rejects(containerHistory(async () => ({ code: 0, stdout: bad, stderr: '' }), EXEC, 0), /container c1 has the exit code "x"/);
});

test('the container history is one bounded read that joins each start with its end; a running container has no exit code', async () => {
  const done = { ...container('c1', 9), exitCode: 3 };
  const running = container('c2', 9, 'deliver');
  const argvs: string[][] = [];
  const out = [eventLine('start', done), eventLine('start', running), eventLine('died', done)].join('\n');
  const got = await containerHistory(async (argv) => (argvs.push(argv), { code: 0, stdout: out, stderr: '' }), EXEC, 1_000_000);
  deepEqual(got, [
    { container: 'c1', repo: EXEC, issue: 9, job: jobId(9), stage: 'shape', startedAt: 1000, endedAt: 2000, exitCode: 3 },
    { container: 'c2', repo: EXEC, issue: 9, job: jobId(9), stage: 'deliver', startedAt: 1000 },
  ]);
  deepEqual(argvs, [[
    'podman', 'events', '--format', 'json', '--stream=false', '--since', '1970-01-01T00:16:40.000Z',
    '--filter', 'type=container', '--filter', 'label=io.github.taco3064.nibfin.repo=o/exec',
  ]]);
  await rejects(
    containerHistory(async () => ({ code: 125, stdout: '', stderr: 'cannot connect to Podman' }), EXEC, 0),
    /^Error: podman events --format json --stream=false .* exited 125: cannot connect to Podman$/,
  );
});

test('init events, the image line, build output and cause codes are read from a Job log', () => {
  const log = [
    `2026-11-26T10:00:00.0000000Z Nibfin image: ghcr.io/taco3064/nibfin@sha256:${'a'.repeat(64)}`,
    '2026-11-26T10:00:01.0000000Z {"type":"system","subtype":"init","model":"claude-opus-4-5","mcp_servers":[{"name":"e2e-probe","status":"connected"}]}',
    '2026-11-26T10:00:02.0000000Z {"type":"assistant","message":"init"}',
    '2026-11-26T10:00:03.0000000Z error TOOL_INSTALL_FAILED: uv python install exited 2',
  ].join('\n');
  deepEqual(initEvents(log), [{ model: 'claude-opus-4-5', mcpServers: [{ name: 'e2e-probe', status: 'connected' }] }]);
  equal(imageLine(log), `ghcr.io/taco3064/nibfin@sha256:${'a'.repeat(64)}`);
  equal(buildOutput(log), undefined);
  equal(buildOutput('STEP 1/3: FROM x'), 'STEP 1/3');
  deepEqual(causeCodes(log), ['TOOL_INSTALL_FAILED']);
  deepEqual(causeCodes('Not a CODE, nor A_, but CONFIG_INVALID and E2E_X'), ['CONFIG_INVALID', 'E2E_X']);
});

test('the image line is the printed digest reference, not the echoed step script or a short digest', () => {
  const ref = `ghcr.io/taco3064/nibfin@sha256:${'0123456789abcdef'.repeat(4)}`;
  const echoed = '2026-11-26T10:00:00.0000000Z \x1b[36;1mecho "Nibfin image: $IMAGE_REF"\x1b[0m';
  const printed = `2026-11-26T10:00:01.0000000Z Nibfin image: ${ref}`;
  equal(imageLine([echoed, printed].join('\n')), ref);
  equal(imageLine(echoed), undefined);
  equal(imageLine(`\ufeff${printed}\x1b[0m\r\nnext`), ref);
  equal(imageLine(`2026-11-26T10:00:00.0000000Z \x1b[36;1mecho "Nibfin image: ${ref}"\x1b[0m`), undefined);
  equal(imageLine('Nibfin image: ghcr.io/taco3064/nibfin@sha256:abc'), undefined);
  equal(imageLine('Nibfin image: ghcr.io/taco3064/nibfin:latest'), undefined);
});

/** A kit whose nibfin-host finished the Shape job of o/exec#9, with its container, record and log. */
function finishedJob() {
  const h = setup();
  const c = { ...container('c1', 9), provider: 'scripted' };
  h.nibfin.containers = [c];
  h.nibfin.records = [
    { repo: EXEC, issue: 9, stage: 'shape', host: 'desk-1a2b3c4d', startedAt: '1970-01-01T00:00:00Z', endedAt: '1970-01-01T00:00:03Z', result: 'success' },
  ];
  h.nibfin.logs.set(c.job, 'the log\n');
  // Saved logs stay under the repository's ignored work directory.
  mkdirSync('.e2e-work', { recursive: true });
  const kit = { ...h.kit, workDir: mkdtempSync(join('.e2e-work', 'joblog-test-')) };
  const saved = (file: string) => readFileSync(join(kit.workDir, 'logs', `${file}.log`), 'utf8');
  return { h, kit, saved, ref: { id: c.job, repo: EXEC, issue: 9, stage: 'shape' } };
}

test('jobLog: waits until nibfin-host no longer lists the job, then reads its host log and its record', async () => {
  const { h, kit, saved, ref } = finishedJob();
  h.nibfin.jobs = [{ ...ref, state: 'running', startedAt: '1970-01-01T00:00:01Z' }];
  let reads = 0;
  const status = kit.ghNibfin;
  kit.ghNibfin = (args) => {
    if (++reads === 4) h.nibfin.jobs = [];
    return status(args);
  };
  const got = await jobLog(kit, ref, 'case-1');
  // The fourth read ends the wait; the fifth gives the record.
  equal(reads, 5);
  deepEqual(got.job, {
    ...ref, state: 'done', host: 'desk-1a2b3c4d', provider: 'scripted', exitCode: 0, result: 'success',
    startedAt: '1970-01-01T00:00:00Z', endedAt: '1970-01-01T00:00:03Z',
  });
  deepEqual([got.text, got.secretFound, got.resultError], ['the log\n', false, undefined]);
  equal(saved('case-1'), 'the log\n');
  deepEqual(h.calls.find((c) => c.argv[1] === 'exec')?.argv, ['podman', 'exec', 'nibfin-host-1', 'nibfin', 'host', 'log', ref.id]);
  // A secret in the log is reported and never saved.
  h.nibfin.logs.set(ref.id, 'leaked claude-token-value here\n');
  equal((await jobLog(kit, ref, 'case-2')).secretFound, true);
  equal(saved('case-2').includes('claude-token-value'), false);
});

test('jobLog: the record is read after the status that first lacks the job, which may be older than the record', async () => {
  const { h, kit, ref } = finishedJob();
  const written = h.nibfin.records;
  h.nibfin.records = [];
  let reads = 0;
  const status = kit.ghNibfin;
  kit.ghNibfin = (args) => {
    if (++reads === 2) h.nibfin.records = written;
    return status(args);
  };
  const got = await jobLog(kit, ref, 'x');
  equal(reads, 2);
  deepEqual([got.job.result, got.job.host, got.resultError], ['success', 'desk-1a2b3c4d', undefined]);
});

test('jobLog: the log is returned also when the status read for the record fails', async () => {
  const { kit, ref } = finishedJob();
  let reads = 0;
  const status = kit.ghNibfin;
  kit.ghNibfin = (args) =>
    ++reads === 2 ? Promise.resolve({ code: 1, stdout: '', stderr: 'no network' }) : status(args);
  const got = await jobLog(kit, ref, 'x');
  equal(got.text, 'the log\n');
  deepEqual(got.job, { ...ref, state: 'done' });
  equal(got.resultError, 'gh nibfin status --json exited 1: stderr: no network; stdout: no output');
});

test('jobLog: the record is read also while nibfin-host restarts after it finished the job', async () => {
  const { h, kit, ref } = finishedJob();
  let reads = 0;
  const status = kit.ghNibfin;
  kit.ghNibfin = (args) => {
    if (++reads === 2) h.nibfin.service = 'activating';
    return status(args);
  };
  const got = await jobLog(kit, ref, 'x');
  equal(reads, 2);
  deepEqual([got.job.result, got.resultError], ['success', undefined]);
});

test('jobLog: a job nibfin-host holds times out naming its code', async () => {
  const { h, kit, ref } = finishedJob();
  h.nibfin.jobs = [{ ...ref, state: 'held', code: 'RESULT_NOT_SENT', startedAt: '1970-01-01T00:00:01Z' }];
  await rejects(
    jobLog(kit, ref, 'held'),
    new RegExp(`^Error: timed out after 300 s waiting for nibfin-host to finish the shape job ${ref.id} of o/exec#9; last read: the job is held with RESULT_NOT_SENT; nibfin-host desk-1a2b3c4d: .*held with RESULT_NOT_SENT`),
  );
});

test('jobLog: a job list that could not be read is not taken for an ended job', async () => {
  const { h, kit, ref } = finishedJob();
  h.nibfin.error = { code: 'jobs_malformed', message: '1 job left out' };
  await rejects(jobLog(kit, ref, 'x'), /last read: its jobs could not be read: it reports jobs_malformed: 1 job left out; /);
});

test('jobLog: the log is returned also when the record cannot be read, with why', async () => {
  const { h, kit, ref } = finishedJob();
  h.nibfin.statusError = { code: 'worker_unreachable', message: 'timed out' };
  const got = await jobLog(kit, ref, 'x');
  equal(got.text, 'the log\n');
  deepEqual(got.job, { ...ref, state: 'done' });
  equal(got.resultError, `the job records of the Nibfin Worker ${WORKER} could not be read: worker_unreachable: timed out`);
  h.nibfin.records = [];
  h.nibfin.statusError = undefined;
  equal((await jobLog(kit, ref, 'x')).resultError, `no job record of the Worker belongs to the shape job ${ref.id} of o/exec#9`);
});

test('the probe script prints no environment value but the memory switch, and the last block is parsed', () => {
  equal(/\$\{?(NIBFIN|GH|GITHUB|CLAUDE_CODE_OAUTH)/.test(PROBE_SCRIPT), false);
  const text =
    'Shape\n```e2e-probe\nuid=1\n```\nlater\n```e2e-probe\nuid=1000\nancestor=sh\nancestor=claude\nexists:CLAUDE.md=yes\nfirst_instruction_line=# Shape\n```\n';
  const p = parseProbe(text);
  deepEqual(p?.get('uid'), ['1000']);
  deepEqual(p?.get('ancestor'), ['sh', 'claude']);
  deepEqual(p?.get('first_instruction_line'), ['# Shape']);
  equal(parseProbe('no block here'), undefined);
});

test('the login settings reader returns derived values, never the token', () => {
  const f = loginFacts({
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    enableAllProjectMcpServers: true,
    sandbox: { enabled: false },
  });
  deepEqual(f, {
    exists: true,
    hasToken: true,
    enableAllProjectMcpServers: true,
    sandboxEnabled: false,
    keys: ['enableAllProjectMcpServers', 'env', 'sandbox'],
  });
  equal(JSON.stringify(f).includes(TOKEN), false);
  deepEqual(loginFacts(undefined).exists, false);
});

test('the Runner .env edit keeps other lines and is idempotent', () => {
  equal(withEnvLine('A=1\nB=2\n', 'NIBFIN_MODEL', 'sonnet'), 'A=1\nB=2\nNIBFIN_MODEL=sonnet\n');
  equal(
    withEnvLine(withEnvLine('A=1\nNIBFIN_MODEL=opus\n', 'NIBFIN_MODEL', 'sonnet'), 'NIBFIN_MODEL', 'sonnet'),
    'A=1\nNIBFIN_MODEL=sonnet\n',
  );
  equal(withEnvLine('A=1\nNIBFIN_MODEL=sonnet\n', 'NIBFIN_MODEL', undefined), 'A=1\n');
  equal(withEnvLine('A=1\n', 'NIBFIN_MODEL', undefined), 'A=1\n');
  const data = mkdtempSync(join(tmpdir(), 'e2e-runner-'));
  const env = { XDG_DATA_HOME: data };
  equal(runnerDir(env, 'claude-1'), join(data, 'nibfin', 'runners', 'claude-1'));
  equal(
    runnerDir({ HOME: '/home/u' }, 'claude-1'),
    join('/home/u', '.local', 'share', 'nibfin', 'runners', 'claude-1'),
  );
  mkdirSync(runnerDir(env, 'claude-1'), { recursive: true });
  writeFileSync(join(runnerDir(env, 'claude-1'), '.env'), 'LANG=C.UTF-8\n');
  editRunnerEnv(env, 'claude-1', 'NIBFIN_MODEL', 'sonnet');
  editRunnerEnv(env, 'claude-1', 'NIBFIN_MODEL', 'sonnet');
  equal(readFileSync(join(runnerDir(env, 'claude-1'), '.env'), 'utf8'), 'LANG=C.UTF-8\nNIBFIN_MODEL=sonnet\n');
});

test('index platforms ignore attestation entries; predicate types come from the DSSE payloads', () => {
  const index = {
    manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } },
      { platform: { os: 'linux', architecture: 'arm64' } },
      { platform: { os: 'unknown', architecture: 'unknown' } },
    ],
  };
  deepEqual(indexPlatforms(index), ['linux/amd64', 'linux/arm64']);
  deepEqual(indexPlatforms({}), []);
  const payload = Buffer.from(JSON.stringify({ predicateType: 'https://slsa.dev/provenance/v1' })).toString('base64');
  deepEqual(predicateTypes({ attestations: [{ bundle: { dsseEnvelope: { payload } } }, { bundle: {} }] }), [
    'https://slsa.dev/provenance/v1',
  ]);
});

test('secret absence is checked in memory', () => {
  equal(freeOfSecrets('a log with *** only', [TOKEN]), true);
  equal(freeOfSecrets(`leaked ${TOKEN}`, [TOKEN]), false);
});

test('redact, excerpt and Checks remove secret values from every printed detail', () => {
  const secret = 'abcdefgh-secret';
  equal(
    redact(`x ${secret} y ${secret}`, [secret]),
    'x [secret value removed by nibfin-e2e] y [secret value removed by nibfin-e2e]',
  );
  equal(redact('short abc kept', ['abc']), 'short abc kept');
  // Redacted before cutting, so no prefix of the value survives a cut through it.
  equal(excerpt(`0123 ${secret}`, 9, [secret]), '0123 [sec');
  equal(excerpt(`0123 ${secret}`, 9, [secret]).includes('abcd'), false);
  const c = new Checks([secret]);
  c.hold('R1.14', 'held', true, `saw ${secret}`);
  const passed = c.outcome(`prefix ${secret}: `);
  equal(passed.status, 'passed');
  equal(passed.reason.includes(secret), false);
  c.hold('R1.14', 'failed', false, `saw ${secret}`);
  const failed = c.outcome();
  equal(failed.status, 'failed');
  equal(failed.reason.includes(secret), false);
  equal(c.failed.join('').includes(secret), false);
});

test('redactDeep redacts every string, key and nested value, and leaves other values', () => {
  const secret = 'deep-secret-value';
  const out = redactDeep({ a: [`x${secret}`, 1, null], [secret]: { b: secret, c: true } }, [secret]);
  deepEqual(out, {
    a: ['x[secret value removed by nibfin-e2e]', 1, null],
    '[secret value removed by nibfin-e2e]': { b: '[secret value removed by nibfin-e2e]', c: true },
  });
});

test('a container watch and a remote wait end with the abort reason when the run is aborted', async () => {
  const { remoteWait } = await import('../../scenarios/lib/waits.ts');
  const h = setup();
  const w = watchJobContainers(h.kit, EXEC, 9);
  const pending = w.started(1, 60 * 60_000, 'the Shape Job container');
  let reads = 0;
  const remote = remoteWait(h.kit, 'PR #3 to merge', 60 * 60_000, 30_000, async () => {
    if (++reads === 3) h.abort();
    return undefined;
  });
  await rejects(remote, /harness budget of 190 min ran out/);
  equal(reads, 3);
  await rejects(pending, /harness budget of 190 min ran out/);
  await rejects(w.died(1, 1000, 'Review'), /harness budget of 190 min ran out/);
  w.stop();
});

test('the projection keeps the Issue label and the start time, and leaves them out when absent', () => {
  const raw = [
    {
      Config: {
        Env: ['NIBFIN_GITHUB_TOKEN=' + TOKEN, 'NIBFIN_RUN_ID=42', 'NIBFIN_RUN_REPO=o/exec'],
        Labels: { 'io.github.taco3064.nibfin.repo': 'o/exec', 'io.github.taco3064.nibfin.issue': '7', other: TOKEN },
      },
      State: { StartedAt: '2026-11-29T10:00:00.123456789Z', Status: 'running' },
    },
  ];
  const p = project(raw);
  equal(p?.issue, '7');
  equal(p?.startedAt, '2026-11-29T10:00:00.123456789Z');
  equal(JSON.stringify(p).includes(TOKEN), false);
  const bare = project([{ Config: { Labels: { 'io.github.taco3064.nibfin.issue': '' } }, State: {} }]);
  equal(bare !== undefined && 'issue' in bare, false);
  equal(bare !== undefined && 'startedAt' in bare, false);
});

test('a kit redacts the sandbox, Claude and both Cloudflare tokens, and leaves out what is not set', () => {
  const env = {
    E2E_SANDBOX_TOKEN: 's',
    E2E_CLAUDE_TOKEN: ' ',
    CLOUDFLARE_API_TOKEN: 'cf',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_API_TOKEN_PEER: 'cf-peer',
  };
  const host = { env, workDir: () => '/tmp/none' } as unknown as HostServices;
  deepEqual(createKit(host, ctxFor()).secrets(), ['s', 'cf', 'cf-peer']);
});
