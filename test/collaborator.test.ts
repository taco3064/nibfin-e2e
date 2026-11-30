import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { HostServices } from '../src/host/services.ts';
import { createProvisioning } from '../src/provisioning.ts';
import { run } from '../src/run.ts';
import { select } from '../src/select.ts';
import { GitHubError } from '../src/host/github.ts';
import type { GitHub } from '../src/host/github.ts';
import type { PeerHandle } from '../src/host/peer.ts';
import type { ProvisioningStep, RunContext, RunTarget } from '../src/types.ts';
import { collaboratorScenarios, hookOutcome, retiring, sharedHostProblems } from '../scenarios/collaborator/index.ts';
import type { ProbeResult } from '../scenarios/collaborator/hook.ts';
import type { Registered } from '../scenarios/collaborator/phases.ts';
import { until } from '../scenarios/collaborator/observe.ts';
import { mainDigest } from '../scenarios/lib/image.ts';
import { classify, ownerChanges, publicRegistration, retire } from '../scenarios/collaborator/phases.ts';
import { runnerEvents } from '../scenarios/lib/runners.ts';
import {
  checkStatus,
  classifyJob,
  parseRegistrationComment,
  parseRequestBody,
  peerImages,
  pinnedDigest,
  refusalProblem,
  replaceDigest,
  requestIssueCount,
  rogueWorkflow,
  tamperTemplate,
  unsignedDigest,
} from '../scenarios/collaborator/parse.ts';
import type { Classified, Job } from '../scenarios/collaborator/parse.ts';
import { RUNNER_REQUEST_TITLE } from '../src/host/config.ts';
import { fakeHostContext, step } from './fixtures.ts';
import { ACTIVE_UNIT, installFastClock } from './host/fakes.ts';
import { testDataHome, writeSlotEnv } from './scenarios/kit.ts';

const SHA = 'b'.repeat(40);
const DIGEST = 'sha256:' + 'd'.repeat(64);

test('request bodies: marker, one ssh-key-id and an optional deploy-key', () => {
  deepEqual(parseRequestBody('Text\n<!-- nibfin:runner-request -->\nssh-key-id: 77\n'), {
    marker: true,
    sshKeyIds: ['77'],
    deployKeys: [],
  });
  deepEqual(
    parseRequestBody(
      '<!-- nibfin:runner-request -->\r\nssh-key-id: 1\r\nssh-key-id: 2\r\ndeploy-key: ssh-ed25519 AAAA\r\n',
    ),
    {
      marker: true,
      sshKeyIds: ['1', '2'],
      deployKeys: ['ssh-ed25519 AAAA'],
    },
  );
  deepEqual(parseRequestBody(null), { marker: false, sshKeyIds: [], deployKeys: [] });
});

test('the registration answer is recognised only with its marker, its fields and an age block', () => {
  const body = [
    '<!-- nibfin:runner-registration -->',
    'requester: peer-login',
    'ssh-key-id: 77',
    'expires-at: 2026-11-26T11:00:00Z',
    '',
    'Run runner add.',
    '',
    '```text',
    '-----BEGIN AGE ENCRYPTED FILE-----',
    'YWdl',
    '-----END AGE ENCRYPTED FILE-----',
    '```',
  ].join('\n');
  deepEqual(parseRegistrationComment(body), {
    requester: 'peer-login',
    sshKeyId: '77',
    expiresAt: '2026-11-26T11:00:00Z',
    armored: true,
  });
  equal(
    parseRegistrationComment(
      body.replace('<!-- nibfin:runner-registration -->', '<!-- nibfin:runner-request-refused -->'),
    ),
    undefined,
  );
  equal(parseRegistrationComment(body.replace('requester: peer-login\n', '')), undefined);
  equal(parseRegistrationComment(body.replace(/-----BEGIN[\s\S]*FILE-----/, ''))?.armored, false);
});

const job = (over: Partial<Job> = {}): Job => ({
  id: 9,
  run_id: 3,
  status: 'completed',
  conclusion: 'success',
  labels: ['self-hosted', 'nibfin-4242'],
  runner_name: 'host-claude-1',
  head_sha: SHA,
  ...over,
});
const ACCEPTED = `Set up runner\nNibfin hook: accepted o/exec@${SHA}, image ${DIGEST}\nNibfin image: ghcr.io/taco3064/nibfin@${DIGEST}\n`;
const REFUSED =
  'Set up runner\nNibfin hook: refused: the workflow is not nibfin-shared-runner.yml. Use the official template.\n';

test('hook classification: accepted, refused, a step on a refused Job, no hook line, another runner', () => {
  const mine = ['host-claude-1'];
  deepEqual(classifyJob(job(), ACCEPTED, mine, ['Nibfin image:']), {
    kind: 'accepted',
    repo: 'o/exec',
    sha: SHA,
    digest: DIGEST,
  });
  deepEqual(classifyJob(job({ conclusion: 'failure' }), REFUSED, mine, ['Nibfin image:', 'e2e-rogue-step-n']), {
    kind: 'refused',
    reason: 'the workflow is not nibfin-shared-runner.yml. Use the official template.',
  });
  match(
    String(
      (
        classifyJob(job({ conclusion: 'failure' }), REFUSED + 'e2e-rogue-step-n\n', mine, ['e2e-rogue-step-n']) as {
          why: string;
        }
      ).why,
    ),
    /a step ran \(e2e-rogue-step-n\)/,
  );
  match(
    String((classifyJob(job({ conclusion: 'success' }), REFUSED, mine, []) as { why: string }).why),
    /refused but concluded success/,
  );
  match(String((classifyJob(job(), 'Set up runner\n', mine, []) as { why: string }).why), /no Nibfin hook line/);
  match(
    String((classifyJob(job({ runner_name: 'owner-claude-1' }), ACCEPTED, mine, []) as { why: string }).why),
    /not on the collaborator's Runners/,
  );
  match(
    String((classifyJob(job(), ACCEPTED.replace(/Nibfin image:.*\n/, ''), mine, []) as { why: string }).why),
    /no step printed "Nibfin image:"/,
  );
  match(
    String((classifyJob(job({ status: 'in_progress' }), ACCEPTED, mine, []) as { why: string }).why),
    /in_progress/,
  );
  match(
    String((classifyJob(job({ head_sha: 'c'.repeat(40) }), ACCEPTED, mine, []) as { why: string }).why),
    /accepted for b+, not the run's head c+/,
  );
});

test('the digest builder replaces exactly one IMAGE_REF digest and fails on zero or two', () => {
  const yml = `env:\n  IMAGE: ghcr.io/taco3064/nibfin\n  IMAGE_REF: ghcr.io/taco3064/nibfin@${DIGEST}\njobs: {}\n`;
  const fake = unsignedDigest('n1');
  match(fake, /^sha256:[0-9a-f]{64}$/);
  const out = replaceDigest(yml, fake);
  equal(out, yml.replace(DIGEST, fake));
  throws(() => replaceDigest('env: {}\n', fake), /has 0 IMAGE_REF lines/);
  throws(() => replaceDigest(yml + `  IMAGE_REF: ghcr.io/taco3064/nibfin@${DIGEST}\n`, fake), /has 2 IMAGE_REF lines/);
});

test('the pinned digest is read from exactly one IMAGE_REF line', () => {
  const yml = `env:\n  IMAGE_REF: ghcr.io/taco3064/nibfin@${DIGEST}\njobs: {}\n`;
  equal(pinnedDigest(yml), DIGEST);
  throws(() => pinnedDigest('env: {}\n'), /has 0 IMAGE_REF lines/);
  throws(() => pinnedDigest(yml + `  IMAGE_REF: ghcr.io/taco3064/nibfin@${DIGEST}\n`), /has 2 IMAGE_REF lines/);
});

test('R5.58 names every request Issue found and the runner add window (Proposal R1.14)', () => {
  const issue = (n: number, at: string, state: string, why: string | null) => ({
    number: n,
    created_at: at,
    state,
    state_reason: why,
    user: { login: 'june-shoal' },
  });
  const started = Date.parse('2026-11-28T10:00:00Z');
  const text = requestIssueCount(
    [issue(11, '2026-11-28T10:00:05Z', 'closed', 'completed'), issue(12, '2026-11-28T10:01:30Z', 'open', null)],
    'june-shoal',
    started,
    started + 180_000,
  );
  match(text, /^R5\.58: expected exactly one "Nibfin runner request" Issue by june-shoal, found 2: /);
  match(text, /#11 \(created 2026-11-28T10:00:05Z, closed\/completed, by june-shoal\)/);
  match(text, /#12 \(created 2026-11-28T10:01:30Z, open\/null, by june-shoal\)/);
  match(text, /runner add ran from 2026-11-28T10:00:00\.000Z to 2026-11-28T10:03:00\.000Z$/);
  match(requestIssueCount([], 'june-shoal', started, started), /found 0: none;/);
  match(text, /; left out: none; runner add ran from /);
});

test('R5.58 names each request Issue left out of the count, with its creation time and why (Proposal R1.14)', () => {
  const issue = (n: number, at: string) => ({
    number: n,
    created_at: at,
    state: 'open',
    state_reason: null,
    user: { login: 'june-shoal' },
  });
  const started = Date.parse('2026-11-28T07:44:57Z');
  const text = requestIssueCount(
    [issue(792, '2026-11-28T07:45:01Z'), issue(793, '2026-11-28T07:45:20Z')],
    'june-shoal',
    started,
    started + 55_000,
    [
      { issue: issue(791, '2026-11-28T07:44:15Z'), why: 'recorded by the public runner add' },
      { issue: issue(790, '2026-11-28T07:44:20Z'), why: 'listed before the command' },
    ],
  );
  match(text, /found 2: #792 \(created 2026-11-28T07:45:01Z, open\/null, by june-shoal\), #793 /);
  match(
    text,
    /; left out: #791 \(created 2026-11-28T07:44:15Z, recorded by the public runner add\), #790 \(created 2026-11-28T07:44:20Z, listed before the command\); runner add ran from 2026-11-28T07:44:57\.000Z to 2026-11-28T07:45:52\.000Z$/,
  );
});

const REF = (d: string) => `ghcr.io/taco3064/nibfin@${d}`;
const OTHER = 'sha256:' + 'e'.repeat(64);
const none = { code: 0, stdout: '', stderr: '' };
const HOOK = '/home/p/.local/share/nibfin/hook';

test("the peer's image is taken from grep's output whatever its exit code, else from runner add's output", () => {
  deepEqual(peerImages({ code: 2, stdout: `${REF(DIGEST)}\n`, stderr: 'grep: x: Permission denied' }, none, HOOK), {
    digests: [REF(DIGEST)],
    where: `${HOOK} (grep also reported: grep: x: Permission denied)`,
  });
  deepEqual(peerImages({ code: 1, stdout: '', stderr: '' }, none, HOOK), {
    unobserved: `no image reference in ${HOOK} or the runner add output`,
  });
  deepEqual(peerImages({ code: 2, stdout: '', stderr: `grep: ${HOOK}: No such file or directory` }, none, HOOK), {
    unobserved: `no image reference in ${HOOK} or the runner add output; grep exited 2: grep: ${HOOK}: No such file or directory`,
  });
  deepEqual(
    peerImages({ code: 1, stdout: '', stderr: '' }, { code: 0, stdout: `pulled ${REF(OTHER)}\n`, stderr: '' }, HOOK),
    { digests: [REF(OTHER)], where: 'runner add output' },
  );
  // A missing hook directory stays visible when the reference came only from runner add's output.
  deepEqual(
    peerImages(
      { code: 2, stdout: '', stderr: 'grep: hook: No such file or directory' },
      { code: 0, stdout: '', stderr: `using ${REF(OTHER)}` },
      HOOK,
    ),
    { digests: [REF(OTHER)], where: 'runner add output (grep also reported: grep: hook: No such file or directory)' },
  );
});

const REASON = '.github/workflows/nibfin-job.yml differs from the official template runner add installed (line 12)';
const peerSeen = { digests: [REF(OTHER)], where: HOOK };

test('a refusal while GHCR :main equals main\'s pin is an R6.8 failure naming both digests and the full reason', () => {
  const text = refusalProblem({
    reason: REASON,
    mainSha: SHA,
    pinned: { digest: DIGEST, source: 'main' },
    latest: { digest: DIGEST },
    peer: peerSeen,
  });
  match(text, /^R6\.8: the official Job on main was refused: /);
  equal(text.includes(REASON), true);
  equal(text.includes(`main ${SHA} pins ${DIGEST} (main's nibfin-job.yml), GHCR :main is ${DIGEST}`), true, text);
  equal(text.includes(`rendered from ${REF(OTHER)} (${HOOK})`), true, text);
  match(text, /Next: /);
});

test('a refusal after GHCR :main moved past main\'s pin is run state naming both digests', () => {
  const text = refusalProblem({
    reason: REASON,
    mainSha: SHA,
    pinned: { digest: DIGEST, source: 'main' },
    latest: { digest: OTHER },
    peer: { unobserved: 'no image reference' },
  });
  match(text, /^run state: the official Job on main \(b{40}\) was refused: /);
  equal(text.includes(REASON), true);
  equal(text.includes(`GHCR :main is ${OTHER}, main pins ${DIGEST}`), true, text);
  match(text, /could not be observed: no image reference/);
  match(text, /Next: /);
});

test('a refusal whose GHCR :main read failed stays an R6.8 failure naming that cause', async () => {
  const fail = (async () => new Response('', { status: 500 })) as typeof fetch;
  let error = '';
  await mainDigest(fail).catch((e: unknown) => (error = (e as Error).message));
  equal(error, 'GHCR token request returned 500');
  const text = refusalProblem({
    reason: REASON,
    mainSha: SHA,
    pinned: { digest: DIGEST, source: 'init', note: 'GET contents returned 404' },
    latest: { error },
    peer: peerSeen,
  });
  match(text, /^R6\.8: /);
  equal(text.includes('GHCR :main is could not be read: GHCR token request returned 500'), true, text);
  equal(text.includes(`${DIGEST} (the init digest; reading main's nibfin-job.yml failed: GET contents returned 404)`), true);
});

test('the template tamper only appends one comment line; the rogue workflow targets the label and echoes the nonce', () => {
  equal(tamperTemplate('a\nb\n', 'n'), 'a\nb\n# e2e tampered n\n');
  equal(tamperTemplate('a', 'n'), 'a\n# e2e tampered n\n');
  const rogue = rogueWorkflow('e2e-hook-rogue-n', 4242, 'n');
  match(rogue, /branches: \["e2e-hook-rogue-n"\]/);
  match(rogue, /runs-on: \[self-hosted, "nibfin-4242"\]/);
  match(rogue, /run: echo e2e-rogue-step-n/);
});

const status = (runners: unknown[], needsAdmin: unknown = true) => ({
  host: { runners: { repo: 'o/exec', runners, githubNeedsAdmin: needsAdmin } },
});
const local = {
  slot: 'claude-1',
  provider: 'claude',
  name: 'peerhost-claude-1',
  configured: true,
  unit: true,
  enabled: true,
  active: true,
  listed: false,
  busy: false,
};

test('status --json for a collaborator: githubNeedsAdmin, only local Runners, no GitHub status', () => {
  deepEqual(checkStatus(status([local]), 1, ['owner-claude-1']), []);
  deepEqual(checkStatus(status([local], false), 1, []), ['.host.runners.githubNeedsAdmin is false, expected true']);
  deepEqual(checkStatus(status([{ ...local, listed: true, status: 'online' }]), 1, []), [
    '.host.runners.runners[0] (claude-1).listed is true, expected false',
    '.host.runners.runners[0] (claude-1).status is "online", expected none (GitHub\'s state needs admin)',
  ]);
  deepEqual(checkStatus(status([local, { ...local, slot: 'x', name: 'owner-claude-1' }]), 1, ['owner-claude-1']), [
    ".host.runners.runners lists 2 Runners, expected the collaborator's 1",
    ".host.runners.runners[1] (x) is the Owner's registration owner-claude-1",
  ]);
  deepEqual(checkStatus(status([{ ...local, active: false }]), 1, []), [
    '.host.runners.runners[0] (claude-1).active is false, expected true',
  ]);
  deepEqual(checkStatus({}, 1, []), ['status --json has no .host.runners']);
});

test('until returns the first value and fails at the deadline with the last observed state', async () => {
  let t = 0;
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  let n = 0;
  equal(await until('x', async () => ({ value: ++n >= 3 ? n : undefined, state: `n=${n}` }), 60_000, clock, 10_000), 3);
  await rejects(
    until('the run', async () => ({ state: `at ${t}` }), 30_000, clock, 10_000),
    /the run: not observed within 30 s; last observed: at 50000/,
  );
});

test('the collaborator step is blocked when nibfin failed, and its scenarios fail against it without teardown', async () => {
  const services = { peerToken: () => 'never', env: {} } as unknown as HostServices;
  const collaborator = createProvisioning(services).find((s) => s.id === 'collaborator') as ProvisioningStep;
  const steps = [
    step('gh-nibfin', { status: 'passed', reason: 'ok' }),
    step('podman', { status: 'passed', reason: 'ok' }),
    step('nibfin', { status: 'failed', reason: 'init failed' }),
    collaborator,
  ];
  const entries = [...new Set(collaboratorScenarios.flatMap((s) => s.rules))].map((id) => ({
    id,
    platforms: ['linux' as const],
    scenarios: collaboratorScenarios.filter((s) => s.rules.includes(id)).map((s) => s.id),
  }));
  const { selected } = select(entries, collaboratorScenarios, { all: true });
  const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false };
  const r = await run({ selection: { all: true }, selected, steps, target, host: fakeHostContext, log: () => {} });
  deepEqual(
    r.provisioning.find((p) => p.id === 'collaborator'),
    {
      id: 'collaborator',
      status: 'failed',
      reason: 'provisioning step nibfin failed: init failed',
      blockedBy: 'nibfin',
    },
  );
  equal(r.scenarios.length, 5);
  for (const s of r.scenarios)
    deepEqual(
      [s.reason, s.blockedBy],
      ['provisioning step collaborator failed: provisioning step nibfin failed: init failed', 'collaborator'],
    );
  deepEqual(r.teardown, []);
  const windows = await run({
    selection: { all: true },
    selected,
    steps,
    target: { ...target, platform: 'windows' },
    host: fakeHostContext,
    log: () => {},
  });
  deepEqual([windows.scenarios, windows.provisioning], [[], []]);
});

/**
 * What the fake collaborator `runner add` does to GitHub: 'a' registers a new id with the
 * collaborator's label; 'b-labelled' replaces the Owner's id 1 with a new id of the same name
 * and the collaborator's label; 'b-unlabelled' adds a new id with the Owner's name and label;
 * 'c' puts the collaborator's label on the Owner's id 1; 'c+a' does 'c' and 'a'; 'none'
 * changes nothing and prints known text.
 */
type AddEffect = 'a' | 'b-labelled' | 'b-unlabelled' | 'c' | 'c+a' | 'none';

/**
 * A host with a collaborator whose `runner add` registers one online Runner; GitHub calls, peer
 * commands and the Owner's commands are recorded in order. `owner` names the Owner's
 * registration id 1 (by default its Runner slot claude-1, the one Runner the `nibfin` facts of
 * `runCollaborator` record) and `add` picks what `runner add` does to GitHub. With
 * `registers: false`, `runner add` exits 0, registers nothing and leaves no slot; with
 * `request` as well, it leaves an open request Issue #7 and a completed
 * nibfin-runner-request.yml run 9001 that failed. The collaborator's `runner remove` stops its
 * Runners, so the registrations with its label go offline; with `loseOwner` it also drops the
 * Owner's id 1 without any recorded cause. With `staleOwner`, GitHub keeps listing the Owner's
 * id 1 online after that remove: as it is (`'as-is'`) or with the Owner's own labels again
 * (`'owner-labels'`). The Owner's `runner remove claude` drops the
 * registrations named after its slots, and its `runner add claude --count <n>` registers
 * host-1-claude-1 … <n> online with new ids (with `ownerAdd: 'wrong'`, claude-2 … <n+1>) and
 * writes their `.env` with provider claude under the test data home.
 */
function retireHost(
  options: {
    owner?: string;
    add?: AddEffect;
    registers?: boolean;
    request?: boolean;
    loseOwner?: boolean;
    staleOwner?: 'as-is' | 'owner-labels';
    ownerAdd?: 'slots' | 'wrong';
  } = {},
) {
  const ownerName = options.owner ?? 'host-1-claude-1';
  const dataHome = testDataHome();
  writeSlotEnv(dataHome, 'claude-1', 'scripted');
  let nextId = 10;
  const effect = options.add ?? 'a';
  const registers = options.registers ?? true;
  let requested = false;
  const events: string[] = [];
  const reg = (id: number, name: string, ...labels: string[]) => ({
    id,
    name,
    status: 'online',
    busy: false,
    labels: labels.map((l) => ({ name: l })),
  });
  // The Owner (user 7) labels its registrations nibfin and its routing label nibfin-7.
  let runners = [reg(1, ownerName, 'nibfin', 'nibfin-7')];
  let local = 0;
  const github: GitHub = {
    ...fakeHostContext.github,
    async rest<T>(method: string, path: string) {
      events.push(`${method} ${path}`);
      if (method === 'GET' && path.endsWith('/permission')) return { status: 200, data: { permission: 'write' } as T };
      if (method === 'GET' && path === '/user') return { status: 200, data: { login: 'owner', id: 7 } as T };
      const m = /\/actions\/runners\/(\d+)$/.exec(path);
      if (method === 'DELETE' && m) {
        runners = runners.filter((r) => r.id !== Number(m[1]));
        return { status: 204, data: undefined as T };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    async list<T>(path: string) {
      if (path.endsWith('/actions/runners')) return runners as T[];
      const opened = new Date().toISOString();
      if (requested && /\/issues\?state=all&creator=/.test(path))
        return [
          {
            number: 7,
            title: 'Nibfin runner request',
            body: null,
            state: 'open',
            state_reason: null,
            created_at: opened,
            user: { login: 'peer-login' },
          },
        ] as T[];
      if (requested && /\/actions\/runs\?event=issues/.test(path))
        return [
          {
            id: 9001,
            event: 'issues',
            status: 'completed',
            conclusion: 'failure',
            head_sha: SHA,
            head_branch: 'main',
            path: '.github/workflows/nibfin-runner-request.yml@refs/heads/main',
            created_at: opened,
          },
        ] as T[];
      return [];
    },
  };
  const peer: PeerHandle = {
    login: 'peer-login',
    id: 42,
    keyId: 77,
    home: '/home/e2epeer',
    dir: '/home/e2epeer/sandbox',
    dataHome: '/home/e2epeer/.local/share',
    async ghNibfin(args) {
      events.push(`peer gh nibfin ${args.join(' ')}`);
      if (args[0] === 'runner' && args[1] === 'add' && !registers) {
        requested = options.request === true;
        return { code: 0, stdout: 'Requested a Runner registration\nwaiting for the answer', stderr: '' };
      }
      if (args[0] === 'runner' && args[1] === 'add') {
        local = 1;
        if (effect === 'b-labelled') runners = [...runners.filter((r) => r.id !== 1), reg(3, ownerName, 'nibfin-42')];
        if (effect === 'b-unlabelled') runners = [...runners, reg(3, ownerName, 'nibfin')];
        if (effect === 'c' || effect === 'c+a')
          runners = runners.map((r) => (r.id === 1 ? { ...r, labels: [{ name: 'nibfin-42' }] } : r));
        if (effect === 'a' || effect === 'c+a') runners = [...runners, reg(2, 'peer-1', 'nibfin-42')];
        if (effect === 'none') return { code: 0, stdout: 'registering claude-1', stderr: 'warning: runner config said x' };
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'runner' && args[1] === 'remove') {
        if (!local) return { code: 1, stdout: '', stderr: 'no_runners: no claude Runner on this host' };
        local = 0;
        runners = runners
          .filter((r) => !(options.loseOwner && r.id === 1))
          .map((r) => {
            if (r.id === 1 && options.staleOwner === 'owner-labels') return reg(1, ownerName, 'nibfin', 'nibfin-7');
            if (r.id === 1 && options.staleOwner === 'as-is') return r;
            return r.labels.some((l) => l.name === 'nibfin-42') ? { ...r, status: 'offline' } : r;
          });
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
    async run(argv) {
      events.push(`peer run ${argv[0] === 'sh' ? `sh ${argv.at(-1)}` : argv.join(' ')}`);
      // The .env edit prints only the provider line it left.
      return { code: 0, stdout: argv[0] === 'sh' ? 'NIBFIN_PROVIDER=scripted\n' : '', stderr: '' };
    },
    stat: async () => undefined,
    // runner add leaves the slot directory claude-1 until runner remove.
    list: async (d) => (local && d.endsWith('/runners') ? ['claude-1'] : []),
    readPublic: async () => '',
    units: async () => [],
    github,
  };
  const ownerGhNibfin = async (args: string[]) => {
    events.push(`owner gh nibfin ${args.join(' ')}`);
    if (args[0] === 'runner' && args[1] === 'remove') {
      runners = runners.filter((r) => !r.name.startsWith('host-1-claude-'));
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'runner' && args[1] === 'add') {
      const n = Number(args[args.indexOf('--count') + 1]);
      for (let i = 1; i <= n; i++) {
        const slot = `claude-${options.ownerAdd === 'wrong' ? i + 1 : i}`;
        writeSlotEnv(dataHome, slot, 'claude');
        runners = [...runners, reg(nextId++, `host-1-${slot}`, 'nibfin', 'nibfin-7')];
      }
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const host = {
    ...fakeHostContext,
    github,
    peer: () => peer,
    ghNibfin: ownerGhNibfin,
    // The unit-state reads of the settle after a restart: every unit active, not recorded.
    exec: async (argv: string[]) =>
      argv[2] === 'show'
        ? { code: 0, stdout: ACTIVE_UNIT, stderr: '' }
        : (events.push(`exec ${argv.join(' ')}`), { code: 0, stdout: '', stderr: '' }),
    browserEnv: () => ({ XDG_DATA_HOME: dataHome }),
  };
  return { host, events, runners: () => runners };
}

// The Owner's restore runs on the context's real clock; the settle after each restart polls every 10 s.
let restoreClock: (() => void) | undefined;
beforeEach(() => (restoreClock = installFastClock()));
afterEach(() => restoreClock?.());

/** Runs the collaborator scenarios the rules select, limited to `only` (scenario ids) when given. */
async function runCollaborator(rules: string[], host: typeof fakeHostContext, only?: string[]) {
  const scenarios = collaboratorScenarios.filter((s) => !only || only.includes(s.id));
  const entries = [...new Set(scenarios.flatMap((s) => s.rules))].map((id) => ({
    id,
    platforms: ['linux' as const],
    scenarios: scenarios.filter((s) => s.rules.includes(id)).map((s) => s.id),
  }));
  const selection = { all: false as const, rules, sections: [] };
  const { selected } = select(entries, scenarios, selection);
  const target: RunTarget = { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false };
  return run({
    selection,
    selected,
    steps: [
      step('nibfin', { status: 'passed', reason: 'ok', facts: { runnerCount: 1 } }),
      step('collaborator', { status: 'passed', reason: 'ok' }, undefined, { requires: ['nibfin'] }),
    ],
    target,
    host,
    log: () => {},
  });
}

test('a selection without the removal scenarios retires the collaborator once, after its last collaborator scenario', async () => {
  const { host, events, runners } = retireHost();
  const r = await runCollaborator(['R5.57', 'R5.64'], host);
  deepEqual(
    r.scenarios.map((s) => s.id),
    ['collaborator-register', 'collaborator-status'],
  );
  // The registration is shared, so `runner add` ran once; the retirement came after status.
  equal(events.filter((e) => e.startsWith('peer gh nibfin runner add')).length, 1);
  const status = events.indexOf('peer gh nibfin status --json');
  const removes = events.flatMap((e, i) => (e === 'peer gh nibfin runner remove claude --yes' ? [i] : []));
  const deletes = events.flatMap((e, i) => (e === 'DELETE /repos/o/exec/actions/runners/2' ? [i] : []));
  equal(removes.length, 1);
  equal(deletes.length, 1);
  equal(status >= 0 && status < (removes[0] as number) && (removes[0] as number) < (deletes[0] as number), true);
  deepEqual(
    runners().map((x) => x.name),
    ['host-1-claude-1'],
  );
  // The Owner's slot stayed online, so no Owner command ran and no note was added.
  equal(events.some((e) => e.startsWith('owner ')), false, events.join('\n'));
  for (const s of r.scenarios) equal(/not retired|restored the Owner/.test(s.reason), false, s.reason);
});

test('a retirement that leaves a registration fails the last collaborator scenario with the reason', async () => {
  const { host } = retireHost();
  const github = {
    ...host.github,
    rest: async <T>(method: string, path: string, body?: unknown, allow?: number[]) =>
      method === 'DELETE' ? { status: 403, data: undefined as T } : host.github.rest<T>(method, path, body, allow),
  };
  const peer = { ...host.peer(), github };
  const r = await runCollaborator(['R5.57'], { ...host, github, peer: () => peer });
  equal(r.scenarios[0]?.status, 'failed');
  match(
    r.scenarios[0]?.reason ?? '',
    /setup: the collaborator's Runner was not retired after the collaborator scenarios: registration peer-1 is still on GitHub/,
  );
});

test('no retirement when no collaborator phase started', async () => {
  // The fake host has no collaborator and no GitHub: touching either would throw.
  deepEqual(await retire({ ...fakeHostContext, github: { ...fakeHostContext.github } } as unknown as RunContext), {
    problems: [],
    notes: [],
  });
});

test("the collaborator's new slot is put on the scripted provider through the peer user, then restarted (R8.27)", async () => {
  const { host, events } = retireHost();
  const r = await runCollaborator(['R5.57'], host);
  const add = events.indexOf('peer gh nibfin runner add claude --count 1 --yes');
  const set = events.indexOf('peer run sh /home/e2epeer/.local/share/nibfin/runners/claude-1/.env');
  const restart = events.indexOf('peer run systemctl --user restart nibfin-runner-claude-1.service');
  equal(add >= 0 && add < set && set < restart, true, events.join('\n'));
  equal(/run state/.test(r.scenarios[0]?.reason ?? ''), false, r.scenarios[0]?.reason);

  const wrong = retireHost();
  const peer = {
    ...wrong.host.peer(),
    run: async (argv: string[]) => ({
      code: 0,
      stdout: argv[0] === 'sh' ? 'NIBFIN_PROVIDER=claude\n' : '',
      stderr: '',
    }),
  };
  const failed = await runCollaborator(['R5.57'], { ...wrong.host, peer: () => peer });
  equal(failed.scenarios[0]?.status, 'failed');
  match(
    failed.scenarios[0]?.reason ?? '',
    /run state: the collaborator's Runner claude-1's \.env has NIBFIN_PROVIDER=claude, expected scripted \(Proposal R8\.27\)/,
  );
});

const SHARED = ['collaborator-status', 'collaborator-hook', 'collaborator-remove'];
const OWN: Record<string, string> = {
  'collaborator-status': 'R5.64',
  'collaborator-hook': 'R6.7, R5.65',
  'collaborator-remove': 'R5.63',
};

test('a runner add that exits 0 and registers nothing stops status, hook and remove as a precondition not reached, with what it observed (R1.14)', async () => {
  const { host, events } = retireHost({ registers: false, request: true });
  const r = await runCollaborator(['R5.64', 'R6.7', 'R5.63'], host, SHARED);
  deepEqual(r.scenarios.map((s) => s.id).sort(), [...SHARED].sort());
  equal(events.filter((e) => e.startsWith('peer gh nibfin runner add')).length, 1);
  const rest = new Set<string>();
  for (const s of r.scenarios) {
    const own = OWN[s.id] as string;
    equal(s.status, 'failed', s.reason);
    match(s.reason, /^precondition not reached: /);
    equal(s.reason.startsWith(`precondition not reached: ${own} not reached: `), true, s.reason);
    match(s.reason, /registered no Runner with the collaborator's label nibfin-42/);
    match(s.reason, /collaborator-register reports the registration itself \(R5\.60\)/);
    match(s.reason, /runner add exited 0: Requested a Runner registration\nwaiting for the answer/);
    match(s.reason, /registrations before: host-1-claude-1 \(online\); after: host-1-claude-1 \(online\)/);
    match(s.reason, /request Issue: #7 open\/none/);
    match(s.reason, /nibfin-runner-request\.yml run: 9001 failure/);
    match(s.reason, /registration answer comment: not found/);
    // The result names the scenario whose registration they needed, so the gate lists them in its request (R8.20).
    equal(s.causedBy, 'collaborator-register', s.id);
    rest.add(s.reason.replace(own, '<rules>'));
  }
  // One helper builds the text, so only the rule part differs.
  equal(rest.size, 1, [...rest].join('\n'));
});

test('a runner add that registers nothing and opened no request reports none for the Issue and the run', async () => {
  const { host } = retireHost({ registers: false });
  const r = await runCollaborator(['R5.64'], host, SHARED);
  const status = r.scenarios.find((s) => s.id === 'collaborator-status');
  equal(status?.status, 'failed');
  match(status?.reason ?? '', /^precondition not reached: R5\.64 not reached: /);
  match(status?.reason ?? '', /request Issue: none; nibfin-runner-request\.yml run: none; registration answer comment: not found/);
});

/**
 * A host whose collaborator `runner add` exits with `code` and prints `stdout` and `stderr` but
 * registers nothing. With `seen`, the command also leaves a closed request Issue #7 and a
 * completed, successful request run 900 for it, as GitHub would list them.
 */
function noRegistrationHost(code: number, stdout: string, stderr: string, seen: boolean) {
  const { host, events } = retireHost();
  const base = host.peer();
  let added = false;
  const now = new Date().toISOString();
  const github: GitHub = {
    ...host.github,
    async list<T>(path: string, key?: string) {
      if (seen && added && /\/issues\?state=all&creator=/.test(path))
        return [
          {
            number: 7,
            title: RUNNER_REQUEST_TITLE,
            body: null,
            state: 'closed',
            state_reason: 'completed',
            created_at: now,
            user: { login: 'peer-login' },
          },
        ] as T[];
      if (seen && added && /\/actions\/runs\?event=issues/.test(path))
        return [
          {
            id: 900,
            event: 'issues',
            status: 'completed',
            conclusion: 'success',
            head_sha: SHA,
            head_branch: 'main',
            path: '.github/workflows/nibfin-runner-request.yml@refs/heads/main',
            created_at: now,
          },
        ] as T[];
      return host.github.list<T>(path, key);
    },
  };
  const peer: PeerHandle = {
    ...base,
    github,
    async ghNibfin(args) {
      if (args[0] === 'runner' && args[1] === 'add') {
        events.push(`peer gh nibfin ${args.join(' ')}`);
        added = true;
        return { code, stdout, stderr };
      }
      return base.ghNibfin(args);
    },
  };
  return { host: { ...host, github, peer: () => peer }, events };
}

test("a zero exit that registered nothing names the shared public registration and quotes both of runner add's streams in status, hook and remove (R1.14)", async () => {
  const { host, events } = noRegistrationHost(0, 'waiting for the answer\ndone', 'warning: answer not decrypted', true);
  const r = await runCollaborator(['R5.64', 'R6.7', 'R5.63'], host, SHARED);
  deepEqual(r.scenarios.map((s) => s.id).sort(), [...SHARED].sort());
  equal(events.filter((e) => e.startsWith('peer gh nibfin runner add')).length, 1);
  for (const s of r.scenarios) {
    equal(s.status, 'failed', s.reason);
    equal(s.reason.startsWith(`precondition not reached: ${OWN[s.id]} not reached: `), true, s.reason);
    match(
      s.reason,
      /the shared public registration made for collaborator-register ran runner add, which registered no Runner with the collaborator's label nibfin-42/,
    );
    match(s.reason, /runner add exited 0: waiting for the answer\ndone \(stdout\); warning: answer not decrypted \(stderr\)/);
    match(s.reason, /after: host-1-claude-1 \(online\); request Issue: #7 closed\/completed/);
    match(s.reason, /nibfin-runner-request\.yml run: 900 success; registration answer comment: not found$/);
  }
});

test('a nonzero exit that registered nothing gives its stderr and shows no request Issue or run', async () => {
  const { host } = noRegistrationHost(1, '', 'request_failed: could not open the request Issue', false);
  const r = await runCollaborator(['R5.64', 'R6.7', 'R5.63'], host, SHARED);
  for (const s of r.scenarios) {
    equal(s.status, 'failed', s.reason);
    equal(s.reason.startsWith(`precondition not reached: ${OWN[s.id]} not reached: `), true, s.reason);
    match(s.reason, /runner add exited 1: no output \(stdout\); request_failed: could not open the request Issue \(stderr\)/);
    match(s.reason, /request Issue: none; nibfin-runner-request\.yml run: none; registration answer comment: not found/);
  }
});

const r = (id: number, name: string, ...labels: string[]) => ({
  id,
  name,
  status: 'online',
  busy: false,
  labels: labels.map((name) => ({ name })),
});

test("classify tells the collaborator's registration from a collision and a take-over of the Owner's", () => {
  const owner = r(1, 'host-1-claude-1', 'self-hosted', 'nibfin');
  const before = [owner, r(5, 'old-claude-1', 'nibfin-42')];
  // (a) a new id with the collaborator's label and a name of its own.
  const a = r(2, 'peer-claude-1', 'nibfin-42');
  deepEqual(classify(before, [...before, a], 'nibfin-42'), { added: [a], collided: [], takenOver: [] });
  // (b) labelled: the Owner's id is replaced by a new one with the same name.
  const b = r(3, 'host-1-claude-1', 'nibfin-42');
  deepEqual(classify(before, [before[1] as typeof owner, b], 'nibfin-42'), {
    added: [b],
    collided: [{ now: b, owner, ownerListed: false }],
    takenOver: [],
  });
  // (b) unlabelled: a new id with the Owner's name next to the Owner's own.
  const u = r(3, 'host-1-claude-1', 'nibfin');
  deepEqual(classify(before, [...before, u], 'nibfin-42'), {
    added: [],
    collided: [{ now: u, owner, ownerListed: true }],
    takenOver: [],
  });
  // (c) the Owner's id now carries the collaborator's label; the old collaborator id 5 is not the Owner's.
  const c = { ...owner, status: 'offline', labels: [{ name: 'nibfin-42' }] };
  deepEqual(classify(before, [c, before[1] as typeof owner], 'nibfin-42'), {
    added: [],
    collided: [],
    takenOver: [{ before: owner, after: c }],
  });
});

const registerReason = async (add: AddEffect) => {
  const { host } = retireHost({ owner: 'host-1-claude-1', add });
  const out = await runCollaborator(['R5.60'], host);
  const s = out.scenarios.find((x) => x.id === 'collaborator-register');
  return { status: s?.status, reason: s?.reason ?? '' };
};

test('R5.60 names a collision even when the collaborator registration appeared', async () => {
  const { status, reason } = await registerReason('b-labelled');
  equal(status, 'failed');
  match(
    reason,
    /R5\.60: new registration host-1-claude-1 \(id 3, labels nibfin-42\) has the name of the Owner registration id 1 \(labels nibfin,nibfin-7\), which is no longer listed \(local slots: claude-1; runner add exit 0;/,
  );
  equal(/no new registration with the collaborator's label/.test(reason), false, reason);
});

test('R5.60 names an unlabelled collision and a take-over with ids, labels and the local slot', async () => {
  const b = await registerReason('b-unlabelled');
  match(
    b.reason,
    /new registration host-1-claude-1 \(id 3, labels nibfin\) has the name of the Owner registration id 1 \(labels nibfin,nibfin-7\), which is still listed \(local slots: claude-1;/,
  );
  match(b.reason, /R5\.60: no new registration with the collaborator's label; registrations: .*; see the take-over or collision above; local slots: claude-1/);
  const c = await registerReason('c');
  match(
    c.reason,
    /R5\.60: the collaborator's runner add took over the Owner registration host-1-claude-1 \(id 1\): status online -> online, labels nibfin,nibfin-7 -> nibfin-42 \(local slots: claude-1;/,
  );
});

test('R5.60 without any GitHub change says so and keeps runner add output on exit 0', async () => {
  const { reason } = await registerReason('none');
  match(
    reason,
    /R5\.60: no new registration with the collaborator's label; registrations: host-1-claude-1 \(online\); nothing changed on GitHub; local slots: claude-1; runner add exit 0; stdout: registering claude-1; stderr: warning: runner config said x/,
  );
});

test('a normal registration has no collision or take-over at R5.60', async () => {
  const { reason } = await registerReason('a');
  equal(/took over|has the name of the Owner|no new registration/.test(reason), false, reason);
});

// R5.75 on a shared host: the Owner is user 333159609, the collaborator user 127829492 (#876's accounts).
const OWNER_ID = 333159609;
const PEER_ID = 127829492;
const PEER_LABEL = `nibfin-${PEER_ID}`;
const OWNER_LABELS = ['self-hosted', 'Linux', 'X64', 'nibfin', `nibfin-${OWNER_ID}`];
const hostName = (user: number, n: number) => `ip-10-0-128-241-ca1872b2-u${user}-claude-${n}`;
const added = { code: 0, stdout: 'registered claude-1', stderr: '' };

/** A `Registered` with only what `sharedHostProblems` reads, classified like the scenario does. */
function shared(before: ReturnType<typeof r>[], after: ReturnType<typeof r>[], command = added): Registered {
  return {
    before,
    after,
    ...classify(before, after, PEER_LABEL),
    command,
    localSlots: ['claude-1'],
  } as unknown as Registered;
}

test('R5.75 passes when each account\'s names carry its User ID and no Owner registration changed', () => {
  const before = [r(115, hostName(OWNER_ID, 1), ...OWNER_LABELS), r(116, hostName(OWNER_ID, 2), ...OWNER_LABELS)];
  const mine = r(200, hostName(PEER_ID, 1), 'self-hosted', 'Linux', 'X64', PEER_LABEL);
  deepEqual(sharedHostProblems(shared(before, [...before, mine]), OWNER_ID, PEER_ID), []);
  // The Owner's labels read back in another order are not a relabel.
  const reordered = { ...(before[0] as ReturnType<typeof r>), labels: [...(before[0] as ReturnType<typeof r>).labels].reverse() };
  deepEqual(sharedHostProblems(shared(before, [reordered, before[1] as ReturnType<typeof r>, mine]), OWNER_ID, PEER_ID), []);
});

test('R5.75 names each Owner and collaborator registration whose name has no User ID', () => {
  const before = [r(1, 'myhost-1a2b3c4d-claude-1', ...OWNER_LABELS), r(2, 'myhost-1a2b3c4d-claude-2', ...OWNER_LABELS)];
  const mine = r(3, 'peerhost-9f9f9f9f-claude-1', PEER_LABEL);
  const problems = sharedHostProblems(shared(before, [...before, mine]), OWNER_ID, PEER_ID);
  equal(problems.length, 3, problems.join('\n'));
  match(
    problems[0] ?? '',
    /^R5\.75: the Owner registration myhost-1a2b3c4d-claude-1 \(id 1, labels self-hosted,Linux,X64,nibfin,nibfin-333159609\) read before the collaborator's runner add does not carry the Owner's User ID 333159609 in its name \(expected …-<hostid>-u333159609-<slot>\)$/,
  );
  match(problems[1] ?? '', /^R5\.75: the Owner registration myhost-1a2b3c4d-claude-2 \(id 2,/);
  match(
    problems[2] ?? '',
    /^R5\.75: the collaborator's registration peerhost-9f9f9f9f-claude-1 \(id 3, labels nibfin-127829492\) does not carry the collaborator's User ID 127829492 in its name$/,
  );
  // A name with the other account's User ID is not the account's own.
  const swapped = r(4, hostName(OWNER_ID, 1), PEER_LABEL);
  match(
    sharedHostProblems(shared([], [swapped]), OWNER_ID, PEER_ID).join('; '),
    /the collaborator's registration ip-10-0-128-241-ca1872b2-u333159609-claude-1 \(id 4.*does not carry the collaborator's User ID 127829492/,
  );
});

test('R5.75 fails a take-over of the Owner registration, naming both label lists and runner add\'s output', () => {
  // #876: the Owner's id 115 is relabelled with the collaborator's label by the collaborator's runner add.
  // Here the collaborator is user 333159609 and the Owner user 127829492, as in #876.
  const name = 'ip-10-0-128-241-ca1872b2-claude-1';
  const before = [r(115, name, 'self-hosted', 'Linux', 'X64', 'nibfin', 'nibfin-127829492')];
  const now = r(115, name, 'self-hosted', 'Linux', 'X64', 'nibfin-333159609');
  const reg = {
    ...shared([], []),
    before,
    after: [now],
    ...classify(before, [now], 'nibfin-333159609'),
    command: { code: 0, stdout: 'Runner claude-1 registered', stderr: '' },
  } as Registered;
  const problems = sharedHostProblems(reg, 127829492, 333159609);
  const text = problems.join('\n');
  match(
    text,
    /R5\.75: the collaborator's runner add took over the Owner registration ip-10-0-128-241-ca1872b2-claude-1 \(id 115\): status online -> online, labels self-hosted,Linux,X64,nibfin,nibfin-127829492 -> self-hosted,Linux,X64,nibfin-333159609 \(local slots: claude-1; runner add exit 0; stdout: Runner claude-1 registered; stderr: \(empty\)\)/,
  );
  equal(/not shown/.test(text), false, text);
});

test('R5.75 fails a new registration with an Owner name, and a relabel that drops the Owner\'s label', () => {
  const owner = r(1, hostName(OWNER_ID, 1), ...OWNER_LABELS);
  const clash = r(3, hostName(OWNER_ID, 1), PEER_LABEL);
  const collided = sharedHostProblems(shared([owner], [clash]), OWNER_ID, PEER_ID).join('\n');
  match(
    collided,
    /R5\.75: new registration ip-10-0-128-241-ca1872b2-u333159609-claude-1 \(id 3, labels nibfin-127829492\) has the name of the Owner registration id 1 \(labels self-hosted,Linux,X64,nibfin,nibfin-333159609\), which is no longer listed \(local slots: claude-1; runner add exit 0;/,
  );
  // The collision text already names the shared name, so it is not reported twice.
  equal(/has the name of an Owner registration/.test(collided), false, collided);

  const relabelled = r(1, hostName(OWNER_ID, 1), 'self-hosted', 'Linux', 'X64', `nibfin-${OWNER_ID}`);
  const mine = r(2, hostName(PEER_ID, 1), PEER_LABEL);
  match(
    sharedHostProblems(shared([owner], [relabelled, mine]), OWNER_ID, PEER_ID).join('\n'),
    /R5\.75: the Owner registration ip-10-0-128-241-ca1872b2-u333159609-claude-1 \(id 1\) was renamed or relabelled by the collaborator's runner add: name ip-10-0-128-241-ca1872b2-u333159609-claude-1 -> ip-10-0-128-241-ca1872b2-u333159609-claude-1, labels self-hosted,Linux,X64,nibfin,nibfin-333159609 -> self-hosted,Linux,X64,nibfin-333159609 \(local slots: claude-1;/,
  );
  const renamed = r(1, 'other-name-claude-1', ...OWNER_LABELS);
  match(
    sharedHostProblems(shared([owner], [renamed, mine]), OWNER_ID, PEER_ID).join('\n'),
    /renamed or relabelled by the collaborator's runner add: name ip-10-0-128-241-ca1872b2-u333159609-claude-1 -> other-name-claude-1/,
  );
});

test('R5.75 does not call a refused runner add a take-over, but the shared host is not shown', () => {
  const before = [r(1, hostName(OWNER_ID, 1), ...OWNER_LABELS)];
  const refused = { code: 1, stdout: '', stderr: 'A runner exists with the same name ip-10-0-128-241-ca1872b2-claude-1' };
  const problems = sharedHostProblems(shared(before, [...before], refused), OWNER_ID, PEER_ID);
  deepEqual(problems, [
    "R5.75: not shown: the collaborator's runner add registered no Runner with nibfin-127829492 on the Owner's host and left the Owner's registrations unchanged (no take-over); runner add exit 1; stdout: (empty); stderr: A runner exists with the same name ip-10-0-128-241-ca1872b2-claude-1",
  ]);
});

test("R5.75 names the GET /user error when the Owner's User ID cannot be read and still judges the rest", () => {
  const before = [r(1, hostName(OWNER_ID, 1), ...OWNER_LABELS)];
  const mine = r(2, 'peerhost-9f9f9f9f-claude-1', PEER_LABEL);
  const problems = sharedHostProblems(shared(before, [...before, mine]), { error: 'HTTP 401 Bad credentials' }, PEER_ID);
  equal(problems[0], "R5.75: the Owner's User ID could not be read (GET /user): HTTP 401 Bad credentials");
  match(problems[1] ?? '', /the collaborator's registration peerhost-9f9f9f9f-claude-1 .* does not carry the collaborator's User ID/);
  equal(problems.length, 2, problems.join('\n'));
});

test('collaborator-register fails a take-over under both R5.60 and R5.75', async () => {
  const { status, reason } = await registerReason('c');
  equal(status, 'failed');
  match(reason, /R5\.60: the collaborator's runner add took over the Owner registration host-1-claude-1 \(id 1\)/);
  match(
    reason,
    /R5\.75: the collaborator's runner add took over the Owner registration host-1-claude-1 \(id 1\): status online -> online, labels nibfin,nibfin-7 -> nibfin-42 \(local slots: claude-1; runner add exit 0;/,
  );
  // The fake's names predate the User ID, so the Owner name check fails with the Owner's id 7 from GET /user.
  match(reason, /R5\.75: the Owner registration host-1-claude-1 \(id 1, labels nibfin,nibfin-7\) .* does not carry the Owner's User ID 7/);
});

test("clean-up deletes the collaborator's own registration and leaves a taken-over Owner registration in place, then the Owner's CLI restores the slot", async () => {
  const { host, events, runners } = retireHost({ add: 'c+a' });
  const out = await runCollaborator(['R5.57'], host);
  // The harness deleted only the collaborator's own id; the Owner's runner remove did the rest.
  deepEqual(
    events.filter((e) => e.startsWith('DELETE')),
    ['DELETE /repos/o/exec/actions/runners/2'],
  );
  deepEqual(
    events.filter((e) => e.startsWith('owner ')),
    ['owner gh nibfin runner remove claude --yes', 'owner gh nibfin runner add claude --count 1 --yes'],
  );
  deepEqual(
    runners().map((x) => [x.id, x.name, x.status]),
    [[10, 'host-1-claude-1', 'online']],
  );
  const reason = out.scenarios[0]?.reason ?? '';
  equal(out.scenarios[0]?.status, 'failed');
  match(
    reason,
    /not retired after the collaborator scenarios: registration host-1-claude-1 \(id 1\) was the Owner's before the collaborator's runner add \(labels nibfin,nibfin-7\) and now carries nibfin-42 \(labels nibfin-42\): the collaborator took over an Owner registration; left in place/,
  );
  match(
    reason,
    /setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 was offline \(registration host-1-claude-1 is offline\): the collaborator's runner add \(public registration\) took over the Owner registration host-1-claude-1 \(id 1\): labels nibfin,nibfin-7 -> nibfin-42/,
  );
});

test("a recorded take-over is restored through the Owner's CLI while GitHub still lists the Owner's slot online after the collaborator's runner remove", async () => {
  // As listed: id 1 still online, carrying only the collaborator's label.
  const asIs = retireHost({ add: 'c+a', staleOwner: 'as-is' });
  const out = await runCollaborator(['R5.57'], asIs.host);
  deepEqual(
    asIs.events.filter((e) => e.startsWith('owner ')),
    ['owner gh nibfin runner remove claude --yes', 'owner gh nibfin runner add claude --count 1 --yes'],
  );
  deepEqual(
    asIs.events.filter((e) => e.startsWith('DELETE')),
    ['DELETE /repos/o/exec/actions/runners/2'],
  );
  const restored = runnerEvents(asIs.host.github).filter((e) => e.kind === 'restored');
  equal(restored.length, 1);
  match(
    restored[0]?.text ?? '',
    /^the Owner's slots were restored after collaborator-register: missing: none; offline: none; taken over: claude-1 \(registration host-1-claude-1 has labels nibfin-42, not nibfin-7\); recorded changes: claude-1; listed: /,
  );
  match(
    out.scenarios[0]?.reason ?? '',
    /setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 carried labels nibfin-42 without nibfin-7 \(registration host-1-claude-1\): the collaborator's runner add \(public registration\) took over the Owner registration host-1-claude-1 \(id 1\): labels nibfin,nibfin-7 -> nibfin-42 \(first changed after the public runner add in collaborator-register\); restored/,
  );

  // As listed: id 1 online with the Owner's labels again, so only the recorded change shows it.
  const stale = retireHost({ add: 'c+a', staleOwner: 'owner-labels' });
  const again = await runCollaborator(['R5.57'], stale.host);
  deepEqual(
    stale.events.filter((e) => e.startsWith('owner ')),
    ['owner gh nibfin runner remove claude --yes', 'owner gh nibfin runner add claude --count 1 --yes'],
  );
  deepEqual(
    stale.runners().map((x) => [x.id, x.name, x.status]),
    [[10, 'host-1-claude-1', 'online']],
  );
  match(
    runnerEvents(stale.host.github).find((e) => e.kind === 'restored')?.text ?? '',
    /^the Owner's slots were restored after collaborator-register: missing: none; offline: none; recorded changes: claude-1; listed: host-1-claude-1 \(online\)$/,
  );
  match(
    again.scenarios[0]?.reason ?? '',
    /setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 had a recorded change: claude-1 after the public runner add in collaborator-register: taken over \(carries the collaborator's label nibfin-42\); was host-1-claude-1 \(id 1, online, labels nibfin,nibfin-7\); now host-1-claude-1 \(id 1, online, labels nibfin-42\); the change appeared since the previous check; restored \(listed before the restore: host-1-claude-1 \(online\)\)/,
  );
});

test("a collision that cost the Owner's claude-1 is restored through the Owner's CLI on the scripted provider and named with both ids", async () => {
  const { host, events, runners } = retireHost({ add: 'b-labelled' });
  const out = await runCollaborator(['R5.57'], host);
  // The collision's new id 3 carries the collaborator's label, so clean-up deletes it and claude-1 is gone.
  deepEqual(
    events.filter((e) => e.startsWith('DELETE') || e.startsWith('owner ') || e.startsWith('exec ')),
    [
      'DELETE /repos/o/exec/actions/runners/3',
      'owner gh nibfin runner remove claude --yes',
      'owner gh nibfin runner add claude --count 1 --yes',
      'exec systemctl --user restart nibfin-runner-claude-1.service',
    ],
  );
  deepEqual(
    runners().map((x) => [x.name, x.status]),
    [['host-1-claude-1', 'online']],
  );
  equal(readFileSync(join(host.browserEnv().XDG_DATA_HOME, 'nibfin', 'runners', 'claude-1', '.env'), 'utf8'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  const s = out.scenarios[0];
  // The restore succeeded, so it is no retirement problem; the step check fails the scenario.
  equal(/not retired/.test(s?.reason ?? ''), false, s?.reason);
  equal(s?.status, 'failed');
  match(
    s?.reason ?? '',
    /run state: the Owner's Runners changed during the collaborator scenarios \(Proposal R8\.19\): claude-1 after the public runner add in collaborator-register: replaced by another id with its name; was host-1-claude-1 \(id 1, online, labels nibfin,nibfin-7\); now host-1-claude-1 \(id 3, online, labels nibfin-42\); the change appeared since the previous check; next step: fix the named step's cause/,
  );
  // The restore's note cites the same slot and step and says it was restored.
  match(
    s?.reason ?? '',
    /; setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 was missing: the collaborator's runner add \(public registration\) collided with the Owner registration host-1-claude-1 \(id 1, labels nibfin,nibfin-7\): new registration id 3 \(labels nibfin-42\), Owner id 1 no longer listed \(first changed after the public runner add in collaborator-register\); restored \(listed before the restore: none\)$/,
  );
  // A loss, then the restore, are recorded for the later scenarios' Runner precondition.
  const kinds = runnerEvents(host.github).map((e) => e.kind);
  deepEqual(kinds, ['lost', 'lost', 'restored']);
  match(runnerEvents(host.github)[1]?.text ?? '', /^claude-1 after the retire in collaborator-register: missing; was host-1-claude-1 \(id 1/);
  match(runnerEvents(host.github)[2]?.text ?? '', /^the Owner's slots were restored after collaborator-register: missing: claude-1;/);
});

test('a passing last collaborator scenario fails on the changed Owner slot and still gains the restore note', async () => {
  const { host } = retireHost({ add: 'b-labelled' });
  const wrapped = retiring({
    id: 'collaborator-register',
    rules: ['R5.57'],
    platforms: ['linux'],
    run: async (ctx) => (await publicRegistration(ctx), { status: 'passed', reason: 'registered' }),
  });
  const ctx = {
    ...host,
    target: { ghNibfinCommit: 'a'.repeat(40), platform: 'linux', realAi: false },
    log: () => {},
    facts: (id: string) => (id === 'nibfin' ? { runnerCount: 1 } : undefined),
    defer: () => {},
    upcoming: () => [],
  } as unknown as RunContext;
  const out = await wrapped.run(ctx);
  // The scenario's own checks passed, but a collaborator step changed claude-1 (Proposal R8.19).
  equal(out.status, 'failed');
  match(out.reason, /^run state: the Owner's Runners changed during the collaborator scenarios \(Proposal R8\.19\): claude-1 after the public runner add in collaborator-register: replaced/);
  match(out.reason, /; setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 was missing: the collaborator's runner add \(public registration\) collided with/);
});

test('a missing Owner slot with no recorded collision or take-over is restored and named as of unknown cause', async () => {
  const { host } = retireHost({ loseOwner: true });
  const out = await runCollaborator(['R5.57'], host);
  match(
    out.scenarios[0]?.reason ?? '',
    /setup: restored the Owner's Runner slots after the collaborator scenarios: claude-1 was missing: cause unknown: no collision or take-over of an Owner registration ending in -claude-1 was recorded; Owner registrations before the first collaborator runner add: host-1-claude-1/,
  );
});

test("a restore that cannot reach exactly the Owner's slots fails the last collaborator scenario with the setup reason, naming the slots and what was listed", async () => {
  const { host } = retireHost({ add: 'b-labelled', ownerAdd: 'wrong' });
  const out = await runCollaborator(['R5.57'], host);
  equal(out.scenarios[0]?.status, 'failed');
  match(
    out.scenarios[0]?.reason ?? '',
    /setup: the collaborator's Runner was not retired after the collaborator scenarios: run state: restoring the Owner's Runner slots claude-1…claude-1 \(missing: claude-1; offline: none; recorded changes: claude-1; listed: none\): o\/exec: expected exactly 1 runner registrations ending in -claude-1; saw host-1-claude-2 \(online\)/,
  );
});

test('ownerChanges names a missing, replaced, taken-over, offline and renamed Owner slot, and nothing for a healthy set', () => {
  const one = r(1, 'host-1-claude-1', 'nibfin');
  const two = r(2, 'host-1-claude-2', 'nibfin');
  const owner = [one, two];
  const label = 'nibfin-42';
  const kinds = (now: ReturnType<typeof r>[]) => ownerChanges(owner, now, label, 2).map((c) => `${c.slot} ${c.kind}`);
  deepEqual(kinds([one, two, r(5, 'peer-claude-1', label)]), []);
  deepEqual(kinds([two]), ['claude-1 missing']);
  const replacement = r(3, 'host-1-claude-1', label);
  deepEqual(kinds([replacement, two]), ['claude-1 replaced']);
  deepEqual(ownerChanges(owner, [replacement, two], label, 2)[0]?.now, [replacement]);
  deepEqual(kinds([{ ...one, labels: [{ name: label }] }, two]), ['claude-1 taken over']);
  deepEqual(kinds([one, { ...two, status: 'offline' }]), ['claude-2 offline']);
  deepEqual(kinds([one, { ...two, name: 'host-9-claude-2' }]), ['claude-2 renamed']);
  // A slot the Owner had no registration for before the first collaborator runner add.
  deepEqual(ownerChanges([one], [one], label, 2).map((c) => `${c.slot} ${c.kind}`), ['claude-2 absent-before']);
});

test('a take-over of the Owner registration is named at the public runner add with the registration before and now', async () => {
  const { host } = retireHost({ add: 'c+a' });
  const out = await runCollaborator(['R5.57'], host);
  const reason = out.scenarios[0]?.reason ?? '';
  equal(out.scenarios[0]?.status, 'failed');
  match(
    reason,
    /run state: the Owner's Runners changed during the collaborator scenarios \(Proposal R8\.19\): claude-1 after the public runner add in collaborator-register: taken over \(carries the collaborator's label nibfin-42\); was host-1-claude-1 \(id 1, online, labels nibfin,nibfin-7\); now host-1-claude-1 \(id 1, online, labels nibfin-42\)/,
  );
  // The restore's note for that slot cites the same step.
  match(reason, /claude-1 was offline .* \(first changed after the public runner add in collaborator-register\); restored/);
});

test("an Owner id that the collaborator's runner remove made disappear points at the CLI (Proposal R5.63)", async () => {
  const { host } = retireHost({ loseOwner: true });
  const out = await runCollaborator(['R5.63'], host, ['collaborator-remove']);
  const s = out.scenarios.find((x) => x.id === 'collaborator-remove');
  equal(s?.status, 'failed');
  match(
    s?.reason ?? '',
    /claude-1 after the public runner remove in collaborator-remove: missing; was host-1-claude-1 \(id 1, online, labels nibfin,nibfin-7\); now none; only the collaborator's gh nibfin runner remove ran between these two reads, and the harness deletes no Owner registration; this points to the CLI deleting a GitHub registration \(Proposal R5\.63\), a gh-nibfin defect reported here, not worked around/,
  );
  // Named once, at the step where it happened, not again at retire.
  equal((s?.reason ?? '').match(/claude-1 after the/g)?.length, 1, s?.reason);
});

test('a failed restore after the collaborator scenarios is recorded for the later scenarios', async () => {
  const { host } = retireHost({ add: 'b-labelled', ownerAdd: 'wrong' });
  await runCollaborator(['R5.57'], host);
  const events = runnerEvents(host.github);
  equal(events.at(-1)?.kind, 'restore-failed');
  match(
    events.at(-1)?.text ?? '',
    /^restoring the Owner's slots after collaborator-register failed: run state: restoring the Owner's Runner slots claude-1…claude-1/,
  );
});

test('a healthy collaborator run records no Owner change and only the restore that found nothing missing', async () => {
  const { host } = retireHost();
  const out = await runCollaborator(['R5.57'], host);
  equal(/Owner's Runners changed/.test(out.scenarios[0]?.reason ?? ''), false, out.scenarios[0]?.reason);
  deepEqual(runnerEvents(host.github), [
    { kind: 'restored', text: "the Owner's slots were restored after collaborator-register (nothing was missing)" },
  ]);
});

/**
 * `retireHost` with what the private phase reads: the execution sandbox reads back private, main
 * is at SHA, and a probe on main dispatches run 123 whose Job ran on the collaborator's Runner
 * peer-1 and was accepted for o/exec@SHA. Every probe dispatch and Job read is recorded.
 */
function privateHost(options: Parameters<typeof retireHost>[0] = {}) {
  const { host, events, runners } = retireHost(options);
  const base = host.github;
  const github: GitHub = {
    ...base,
    async rest<T>(method: string, path: string, body?: unknown, allow?: number[]) {
      if (method === 'GET' && path === '/repos/o/exec')
        return (events.push(`${method} ${path}`), { status: 200, data: { visibility: 'private' } as T });
      if (method === 'GET' && path === '/repos/o/exec/branches/main')
        return (
          events.push(`${method} ${path}`),
          { status: 200, data: { commit: { sha: SHA, commit: { tree: { sha: 't'.repeat(40) } } } } as T }
        );
      if (method === 'POST' && path === '/repos/o/exec/issues')
        return (events.push(`${method} ${path}`), { status: 201, data: { number: 5 } as T });
      if (method === 'POST' && path.endsWith('/dispatches'))
        return (events.push(`${method} ${path}`), { status: 200, data: { workflow_run_id: 123 } as T });
      if (method === 'GET' && path === '/repos/o/exec/actions/runs/123')
        return (events.push(`${method} ${path}`), { status: 200, data: { status: 'completed' } as T });
      return base.rest<T>(method, path, body, allow);
    },
    async list<T>(path: string, key?: string) {
      if (path.startsWith('/repos/o/exec/actions/runs/123/jobs')) {
        events.push(`list ${path}`);
        return [job({ id: 55, run_id: 123, labels: ['self-hosted', 'nibfin-42'], runner_name: 'peer-1' })] as T[];
      }
      return base.list<T>(path, key);
    },
    async download(path: string) {
      events.push(`download ${path}`);
      return { status: 200, text: ACCEPTED };
    },
  };
  const peer: PeerHandle = { ...host.peer(), github };
  return { host: { ...host, github, peer: () => peer }, events, runners };
}

/**
 * `privateHost` (a `runner add` that registers nothing and requests) whose request Issue list follows the collaborator's `runner add` calls: the
 * public one opens request #20 (created 42 s before it, inside the one-minute skew allowance
 * of the private read), the private one opens #21 (and #22 with `twoPrivate`). The read the
 * private `register` makes before its command misses #20, as the release gate's list did;
 * every other read lists all Issues opened so far. #20's body has two deploy-key lines, so
 * an R5.61 check reading it would fail; #21's is a well-formed private request.
 */
function phasesHost(options: { twoPrivate?: boolean } = {}) {
  const base = privateHost({ registers: false, request: true });
  const inner = base.host.peer();
  let adds = 0;
  let readsSinceAdd = 0;
  const opened: { number: number; created_at: string; body: string }[] = [];
  const body = (...keys: string[]) =>
    ['<!-- nibfin:runner-request -->', 'ssh-key-id: 77', ...keys.map((k) => `deploy-key: ssh-ed25519 ${k}`)].join('\n');
  const github: GitHub = {
    ...base.host.github,
    async list<T>(path: string, key?: string) {
      if (!/\/issues\?state=all&creator=/.test(path)) return base.host.github.list<T>(path, key);
      readsSinceAdd++;
      // The second read after the public add is the private register's before-command read.
      const listed = adds === 1 && readsSinceAdd > 1 ? [] : opened;
      return listed.map((i) => ({
        ...i,
        title: 'Nibfin runner request',
        state: 'open',
        state_reason: null,
        user: { login: 'peer-login' },
      })) as T[];
    },
  };
  const peer: PeerHandle = {
    ...inner,
    github,
    async ghNibfin(args) {
      const r = await inner.ghNibfin(args);
      if (args[0] === 'runner' && args[1] === 'add') {
        adds++;
        readsSinceAdd = 0;
        const now = Date.now();
        if (adds === 1) opened.push({ number: 20, created_at: new Date(now - 42_000).toISOString(), body: body('AAAA', 'AAAB') });
        if (adds === 2) {
          opened.push({ number: 21, created_at: new Date(now).toISOString(), body: body('BBBB') });
          if (options.twoPrivate) opened.push({ number: 22, created_at: new Date(now).toISOString(), body: body('CCCC') });
        }
      }
      return r;
    },
  };
  return { ...base, host: { ...base.host, github, peer: () => peer } };
}

test("the private phase never counts the public runner add's request Issue, even one its before-command read missed (R5.58)", async () => {
  const { host } = phasesHost();
  const r = await runCollaborator(['R5.58', 'R6.8'], host, ['collaborator-register', 'collaborator-private']);
  const priv = r.scenarios.find((s) => s.id === 'collaborator-private');
  const reason = priv?.reason ?? '';
  equal(/R5\.58: expected exactly one/.test(reason), false, reason);
  equal(/R5\.58: request Issue/.test(reason), false, reason);
  // #21, not #20, is the request the R5.61 deploy-key check read.
  equal(/R5\.61: request has deploy-key lines/.test(reason), false, reason);
  // The public phase still counts its own request as one.
  const pub = r.scenarios.find((s) => s.id === 'collaborator-register');
  equal(/R5\.58: expected exactly one/.test(pub?.reason ?? ''), false, pub?.reason);
});

test('two request Issues the private runner add opened still fail R5.58, naming the public request left out (R1.14)', async () => {
  const { host } = phasesHost({ twoPrivate: true });
  const r = await runCollaborator(['R5.58', 'R6.8'], host, ['collaborator-register', 'collaborator-private']);
  const reason = r.scenarios.find((s) => s.id === 'collaborator-private')?.reason ?? '';
  match(
    reason,
    /R5\.58: expected exactly one "Nibfin runner request" Issue by peer-login, found 2: #21 \(created [^)]+\), #22 \(created [^)]+\); left out: #20 \(created [^,]+, recorded by the public runner add\); runner add ran from /,
  );
});

const PRIVATE_NOT_REACHED =
  "precondition not reached: R6.8, R5.63 (the collaborator's registration stays on GitHub after runner remove) not reached: collaborator-private's private runner add registered no Runner with the collaborator's label nibfin-42, so the hook probe on main was skipped";

test('a private runner add that registers nothing skips the hook probe and still removes, reads and cleans up', async () => {
  const { host, events } = privateHost({ registers: false, request: true });
  const r = await runCollaborator(['R6.8'], host, ['collaborator-private']);
  deepEqual(
    r.scenarios.map((s) => s.id),
    ['collaborator-private'],
  );
  // No probe: no target Issue, no dispatch, no run or Job read.
  for (const e of events)
    equal(/\/issues$|dispatches|actions\/runs\/123|\/jobs|download/.test(e), false, events.join('\n'));
  const add = events.indexOf('peer gh nibfin runner add claude --count 1 --yes');
  const main = events.indexOf('GET /repos/o/exec/branches/main');
  const remove = events.indexOf('peer gh nibfin runner remove claude --yes');
  equal(add >= 0 && add < main && main < remove, true, events.join('\n'));
  // The R5.63 reads after the remove ran: its exit failure is in the reason.
  match(r.scenarios[0]?.reason ?? '', /R5\.63: runner remove exited 1: no_runners/);
});

test('a private runner add that registers nothing names the missing registration after the failures of the checks that ran (R1.14)', async () => {
  const { host } = privateHost({ registers: false, request: true });
  const r = await runCollaborator(['R6.8'], host, ['collaborator-private']);
  const s = r.scenarios[0];
  equal(s?.status, 'failed');
  // Its own private runner add is not another scenario's product: no cause is named.
  equal(s?.causedBy, undefined);
  const reason = s?.reason ?? '';
  // Ordinary failures of the checks that ran come first, then the precondition.
  match(reason, /^R5\.58: /);
  const at = reason.indexOf(PRIVATE_NOT_REACHED);
  equal(at > 0, true, reason);
  const before = reason.slice(0, at);
  match(before, /R5\.61: no deploy key nibfin-runner-peer-login on the execution sandbox/);
  match(before, /R5\.60: no new registration with the collaborator's label/);
  match(before, /R5\.63: runner remove exited 1: no_runners/);
  match(before, /R5\.63: deploy key nibfin-runner-peer-login is gone from GitHub after runner remove/);
  equal(/R6\.8: |R5\.63: registration /.test(reason), false, reason);
  const after = reason.slice(at);
  equal(/collaborator-register/.test(after), false, after);
  match(after, /runner add exited 0: Requested a Runner registration\nwaiting for the answer \(stdout\); no output \(stderr\)/);
  match(after, /registrations before: host-1-claude-1 \(online\); after: host-1-claude-1 \(online\)/);
  match(after, /request Issue: #7 open\/none; nibfin-runner-request\.yml run: 9001 failure; registration answer comment: not found/);
  match(after, /; take-overs and collisions: none$/);

  // A take-over the private runner add recorded is named in place of none.
  const taken = privateHost({ add: 'c' });
  const t = await runCollaborator(['R6.8'], taken.host, ['collaborator-private']);
  const text = t.scenarios[0]?.reason ?? '';
  const from = text.indexOf(PRIVATE_NOT_REACHED);
  equal(from > 0, true, text);
  match(
    text.slice(from),
    /take-overs and collisions: the collaborator's runner add took over the Owner registration host-1-claude-1 \(id 1\): status online -> online, labels nibfin,nibfin-7 -> nibfin-42/,
  );
});

test('a private runner add that registered the Runner probes main and judges R6.8 as before', async () => {
  const { host, events } = privateHost();
  const r = await runCollaborator(['R6.8'], host, ['collaborator-private']);
  const reason = r.scenarios[0]?.reason ?? '';
  const dispatch = events.indexOf('POST /repos/o/exec/actions/workflows/nibfin-shared-runner.yml/dispatches');
  const remove = events.indexOf('peer gh nibfin runner remove claude --yes');
  equal(dispatch >= 0 && dispatch < remove, true, events.join('\n'));
  equal(events.includes('download /repos/o/exec/actions/jobs/55/logs'), true, events.join('\n'));
  equal(reason.includes('precondition not reached'), false, reason);
  // The probe was accepted for main, so no R6.8 problem; the registration stays after remove.
  equal(/R6\.8: |R5\.63: registration /.test(reason), false, reason);
});

test('a probe whose branch setup gets a GitHub 5xx is reported as run state naming the case, the step and the call, not as an R6.7 verdict (R1.14)', async () => {
  const { host } = retireHost();
  const job = `jobs:\n  run:\n    env:\n      IMAGE_REF: ghcr.io/x/nibfin@${DIGEST}\n`;
  const github: GitHub = {
    ...host.github,
    async rest<T>(method: string, path: string, body?: unknown, allow?: number[]) {
      if (method === 'GET' && path.endsWith('/branches/main'))
        return { status: 200, data: { commit: { sha: SHA, commit: { tree: { sha: 'tree0' } } } } as T };
      if (method === 'GET' && path.includes('/contents/')) {
        const text = path.includes('nibfin-job.yml') ? job : 'name: shared\n';
        return { status: 200, data: { content: Buffer.from(text).toString('base64') } as T };
      }
      if (method === 'POST' && path.endsWith('/git/trees'))
        throw new GitHubError(method, path, 502, 'Server Error (after 3 tries)');
      if (method === 'POST' && path.endsWith('/git/commits')) return { status: 201, data: { sha: 'c'.repeat(40) } as T };
      if (method === 'POST' && path.endsWith('/git/refs')) return { status: 201, data: {} as T };
      if (method === 'POST' && path.endsWith('/issues')) throw new GitHubError(method, path, 503, 'Unavailable');
      return host.github.rest<T>(method, path, body, allow);
    },
  };
  const peer = { ...host.peer(), github };
  const r = await runCollaborator(['R6.7'], { ...host, github, peer: () => peer }, ['collaborator-hook']);
  const hook = r.scenarios.find((s) => s.id === 'collaborator-hook');
  equal(hook?.status, 'failed', hook?.reason);
  const reason = hook?.reason ?? '';
  match(reason, /^run state: hook probe main \(main\): creating the hook target Issue failed: GitHub POST \/repos\/[^ ]+\/issues returned 503: Unavailable;/);
  match(
    reason,
    /run state: hook probe template \(e2e-hook-template-[0-9a-f]+\): creating branch e2e-hook-template-[0-9a-f]+: tree failed: GitHub POST \/repos\/[^ ]+\/git\/trees returned 502: Server Error \(after 3 tries\); the job-started hook was not exercised for this case/,
  );
  match(reason, /run state: hook probe control \(e2e-hook-control-[0-9a-f]+\): creating the hook target Issue failed/);
  match(reason, /run state: hook probe rogue \(e2e-hook-rogue-[0-9a-f]+\): creating branch e2e-hook-rogue-[0-9a-f]+: tree failed/);
  equal(/R6\.7 \w+: /.test(reason), false, reason);
});

const probeResult = (c: ProbeResult['case'], classified: Classified, extra: Partial<ProbeResult> = {}): ProbeResult => ({
  case: c,
  ref: c === 'main' ? 'main' : `e2e-hook-${c}-1`,
  runId: 5,
  classified,
  ...extra,
});
const accepted: Classified = { kind: 'accepted', repo: 'o/exec', sha: SHA, digest: DIGEST };
const refused: Classified = { kind: 'refused', reason: 'not the official template' };
const expectedMain = { execution: 'o/exec', mainSha: SHA, digest: DIGEST };

test('a Job that ran and was classified invalid is still an R6.7 problem', () => {
  const out = hookOutcome(
    [
      probeResult('main', accepted),
      probeResult('control', accepted),
      probeResult('template', { kind: 'invalid', why: 'the hook printed no answer' }),
      probeResult('digest', refused),
      probeResult('rogue', refused),
    ],
    expectedMain,
  );
  equal(out.status, 'failed');
  equal(out.reason, 'R6.7 template: expected refused, got invalid: the hook printed no answer');
});

test('run state comes first, the failed case gets no R6.7 verdict, and a control whose setup failed adds no isolation verdict', () => {
  const setup = { step: 'creating branch e2e-hook-control-1: ref', cause: 'GitHub POST /repos/o/exec/git/refs returned 502: Server Error' };
  const out = hookOutcome(
    [
      probeResult('main', accepted),
      probeResult('control', { kind: 'invalid', why: setup.cause }, { runId: undefined, setup }),
      probeResult('template', refused),
      probeResult('digest', { kind: 'invalid', why: 'no hook line' }),
      probeResult('rogue', refused),
    ],
    expectedMain,
  );
  equal(out.status, 'failed');
  equal(
    out.reason,
    "run state: hook probe control (e2e-hook-control-1): creating branch e2e-hook-control-1: ref failed: GitHub POST /repos/o/exec/git/refs returned 502: Server Error; the job-started hook was not exercised for this case; next step: fix the named step's cause and run the scenario again; R6.7 digest: expected refused, got invalid: no hook line",
  );
  // A control that ran and was not accepted keeps the isolation verdict.
  const ran = hookOutcome(
    [
      probeResult('main', accepted),
      probeResult('control', refused),
      probeResult('template', refused),
      probeResult('digest', refused),
      probeResult('rogue', refused),
    ],
    expectedMain,
  );
  match(ran.reason, /R6\.7 template: refused, but not isolated because the control dispatch on a branch was not accepted/);
});
