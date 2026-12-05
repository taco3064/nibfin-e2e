// init-settings over the fake GitHub and a simulated init: what it must leave alone, and the restore.
import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  CI_JOB,
  FLOW_LABELS,
  actionsConfigChanges,
  checkGistWorker,
  checkNoCloudflare,
  checkRegistrations,
  hostSettings,
  initSettings,
  prerequisites,
  registeredHosts,
} from '../../scenarios/management/init-settings.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { Check } from '../../scenarios/lib/check.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import { CLOUDFLARE_ENV_BLANK } from '../../scenarios/lib/worker-gist.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { BASE_TREE, EXEC, PEER, mainFiles, recordGist, setup } from './kit.ts';
import { WORKER } from './nibfin-host.ts';
import { ctxFor } from './sim.ts';

type Harness = ReturnType<typeof setup>;
const CI = '.github/workflows/ci.yml';

/** init's rules for main (Proposal R5.76); without a CI job it requires no check (R5.77). */
const initRules = (ci: boolean): NonNullable<FakeRuleset['rules']> => [
  {
    type: 'pull_request',
    parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, required_review_thread_resolution: true },
  },
  ...(ci
    ? [
        {
          type: 'required_status_checks',
          parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: CI_JOB }] },
        },
      ]
    : []),
  { type: 'non_fast_forward' },
  { type: 'deletion' },
];

/** Applies init's settings to a sandbox and returns its output. */
function simulateInit(h: Harness, name: string): string {
  const repo = h.repo(name);
  if (!h.nibfin.repos.includes(name)) h.nibfin.repos.push(name);
  for (const l of FLOW_LABELS) if (!repo.labels.includes(l)) repo.labels.push(l);
  Object.assign(repo.settings, {
    delete_branch_on_merge: false,
    pull_request_creation_policy: 'collaborators_only',
    allow_rebase_merge: true,
    allow_squash_merge: false,
    allow_merge_commit: false,
  });
  const out = [`https://github.com/${name}/settings`, 'merge methods: rebase only'];
  if (!Array.isArray(repo.rulesets)) return [...out, 'the plan has no rulesets'].join('\n');
  const ci = mainFiles(h, name)?.has(CI) ?? false;
  const found = repo.rulesets[0];
  if (!found)
    repo.rulesets.push({
      id: 900 + h.calls.length,
      name: 'Nibfin',
      target: 'branch',
      enforcement: 'active',
      conditions: {},
      bypass_actors: [],
      rules: initRules(ci),
    });
  else {
    const completed = (found.rules ?? []).map((r) => {
      const p = structuredClone(r.parameters ?? {});
      if (r.type === 'pull_request') Object.assign(p, { dismiss_stale_reviews_on_push: true, required_review_thread_resolution: true });
      if (r.type === 'required_status_checks') {
        p.strict_required_status_checks_policy = false;
        const checks = p.required_status_checks as { context: string }[];
        if (!checks.some((x) => x.context === CI_JOB)) checks.push({ context: CI_JOB });
      }
      return r.parameters ? { ...r, parameters: p } : r;
    });
    const missing = initRules(ci).filter((r) => !completed.some((x) => x.type === r.type));
    found.rules = [...completed, ...missing];
    out.push(`ruleset ${found.name}: up to date off`);
  }
  const protection = repo.protection as { required_status_checks: { strict: boolean } } | undefined;
  if (protection) {
    repo.protection = { ...protection, required_status_checks: { ...protection.required_status_checks, strict: false } };
    out.push('branch protection on main: up to date off');
  }
  out.push('require a pull request, dismiss stale approvals, resolve conversations', 'block force pushes', 'restrict deletions');
  out.push(ci ? `require status checks ${CI_JOB}` : 'no CI job found');
  return out.join('\n');
}

/** The scenario after a provisioning init on both sandboxes; `after` runs at the end of each later init and may replace parts of its result. */
function harness(after: (h: Harness, n: number) => Partial<ExecResult> | undefined = () => undefined) {
  let n = 0;
  const h: Harness = setup({
    peerRulesets: 'upgrade',
    respond: (argv) => {
      if (argv.slice(0, 3).join(' ') !== 'gh nibfin init') return undefined;
      const stdout = simulateInit(h, EXEC);
      return { stdout, ...after(h, n++) };
    },
  });
  h.nibfin.owner = 'Owner';
  recordGist(h);
  const base = h.fake.trees.get(BASE_TREE);
  base?.delete('.github/workflows/nibfin-issue.yml');
  base?.set(CI, { mode: '100644', content: 'on: pull_request\n' });
  const commands = [EXEC, PEER].map((name) => ({ args: ['init'], code: 0, stdout: simulateInit(h, name), stderr: '' }));
  const nibfin = { ...h.kit.facts('nibfin'), commands, hostBefore: {} };
  const ctx: RunContext = {
    ...ctxFor({ nibfin }),
    github: h.kit.github,
    exec: h.kit.exec,
    ghNibfin: (args, options) => h.kit.exec(['gh', 'nibfin', ...args], options),
  };
  const restored = () => {
    const r = h.repo(EXEC);
    equal(r.commits.get(r.branches.get('main') ?? '')?.tree, BASE_TREE);
    deepEqual([...r.branches.keys()], ['main']);
    deepEqual(r.pulls.filter((p) => p.state === 'open'), []);
    equal(r.protection, undefined);
    deepEqual((r.rulesets as FakeRuleset[]).map((x) => [x.name, x.rules]), [['Nibfin', initRules(true)]]);
  };
  return { h, commands, run: async () => initSettings(() => h.kit).run(ctx), restored };
}
/** The parts of the fake's status output the host tests change. */
interface StatusJson {
  nibfin: { workers: { hosts?: { name: string; online: boolean }[]; statusError?: typeof UNREAD }[] };
}
const UNREAD = { code: 'worker_error', message: 'HTTP 503' };
const outcome = (o: unknown) => o as { status: string; reason: string };
const openPull = (h: Harness, number: number) => {
  h.repo(EXEC).branches.set(`b${number}`, 'c0');
  h.repo(EXEC).pulls.push({ number, state: 'open', head: { sha: 'c0', ref: `b${number}` } });
};

test('init-settings passes when init registers, applies the settings and writes nothing, and restores the sandbox', async () => {
  const t = harness();
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  t.restored();
  const inits = t.h.calls.filter((x) => x.argv.join(' ') === 'gh nibfin init --yes');
  equal(inits.length, 2);
  for (const { options } of inits) for (const name of CLOUDFLARE_ENV_BLANK) equal(options.env?.[name], '', name);
});

test('a provisioning init that reports no CI job passes without a required check and names the part not exercised', async () => {
  const t = harness();
  // The provisioning init ran on a main without the CI workflow; the later inits see it again.
  const rulesets = t.h.repo(EXEC).rulesets as FakeRuleset[];
  rulesets.splice(0, rulesets.length, { ...(rulesets[0] as FakeRuleset), rules: initRules(false) });
  const command = t.commands[0] as { stdout: string };
  command.stdout = command.stdout.replace(`require status checks ${CI_JOB}`, 'no CI job found');
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  match(out.reason, /every R5\.76 rule except the required status check/);
  match(out.reason, /note: R5\.76's required status check for the CI job test was not exercised: .*\("no CI job found"\)$/);
});

test('a later init that signs in to Cloudflare or fails without it fails R5.36, and the sandbox is restored', async () => {
  for (const at of [0, 1]) {
    const t = harness((_h, n) => (n === at ? { code: 1, stderr: 'Run wrangler login first' } : undefined));
    const { reason } = outcome(await t.run());
    match(reason, /R5\.36: init --yes on .*, run with no Cloudflare credential, exited 1; /);
    match(reason, /R5\.36: init --yes on .* shows a Cloudflare login in the line "Run wrangler login first"/);
    t.restored();
  }
});

test('a host init adds at the Worker, and another Worker in the gist, are named while the restore still runs', async () => {
  const t = harness((h, n) => {
    if (n === 0) h.nibfin.others.push({ name: 'added-1', online: false });
  });
  recordGist(t.h, 'https://nibfin-1.other.workers.dev');
  const { reason } = outcome(await t.run());
  match(reason, /R5\.36: init --yes on o\/exec changed the hosts registered with the Worker in gh nibfin status --json from \[desk-1a2b3c4d\] to \[added-1, desk-1a2b3c4d\]/);
  match(reason, /R5\.89: gh nibfin status -R o\/exec --json reports registration\.worker/);
  t.restored();
});

test('a host list that cannot be read is an R5.36 problem and the other checks still run', async () => {
  const t = harness((h, n) => {
    if (n === 0) h.nibfin.install({ scripted: 3 });
  });
  const status = t.h.nibfin.status.bind(t.h.nibfin);
  t.h.nibfin.status = () => {
    const s = status() as unknown as StatusJson;
    delete s.nibfin.workers[0]?.hosts;
    return { ...s, nibfin: { ...s.nibfin, workers: [{ ...s.nibfin.workers[0], statusError: UNREAD }] } };
  };
  recordGist(t.h, 'https://nibfin-1.other.workers.dev');
  const { reason } = outcome(await t.run());
  match(reason, /R5\.36: the hosts registered with https:\S+ could not be read from gh nibfin status --json: worker_error: HTTP 503/);
  match(reason, /R5\.36: .* changed the nibfin-host settings .*slots scripted 2\] to \[.*slots scripted 3\]/);
  match(reason, /R5\.89: /);
  t.restored();
});

test('a later init that opens a pull request fails R5.35 and R5.37, and the restore removes it', async () => {
  for (const at of [0, 1]) {
    const t = harness((h, n) => {
      if (n === at) openPull(h, 50);
    });
    const { reason } = outcome(await t.run());
    match(reason, /R5\.35: init --yes on o\/exec .* opened pull request #50; init writes no file/);
    match(reason, /R5\.35: .* created the branch b50/);
    match(reason, /R5\.37: .* opened #50 although main has no old Nibfin workflow file/);
    t.restored();
  }
});

test('a second init that moves main, sets a Secret or variable or changes the slots is named, and main is restored', async () => {
  const t = harness((h, n) => {
    if (n !== 0) return;
    const r = h.repo(EXEC);
    h.fake.trees.set('wrote', new Map([['x', { mode: '100644', content: 'x' }]]));
    r.commits.set('bad', { tree: 'wrote', parents: ['c0'] });
    r.branches.set('main', 'bad');
    r.secrets.push('NIBFIN_GITHUB_TOKEN');
    r.variables.push('NIBFIN_NEW');
    h.nibfin.install({ scripted: 3 });
  });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.35: .* moved main from c0 to bad/);
  match(reason, /R5\.35: init --yes on o\/exec added the Secret NIBFIN_GITHUB_TOKEN, added the variable NIBFIN_NEW; init sets no Secret or variable/);
  match(reason, /R5\.36: init --yes on o\/exec changed the nibfin-host settings in gh nibfin status --json from \[.*slots scripted 2\] to \[.*slots scripted 3\]/);
  t.restored();
});

test('a restore that cannot remove a pull request names it, the recorded problems, and still puts the rulesets back', async () => {
  const t = harness((h, n) => {
    if (n === 0) openPull(h, 50);
  });
  t.h.fake.failures.set(`PATCH /repos/${EXEC}/pulls/50`, 403);
  await rejects(
    t.run,
    /^Error: restoring o\/exec after the drift step did not stick: o\/exec: pull request #50 is still open \(.*403.*recorded before: R5\.35: .*opened pull request #50/,
  );
  deepEqual((t.h.repo(EXEC).rulesets as FakeRuleset[]).map((x) => x.name), ['Nibfin']);
});

test('a Secret and an unexpected variable after init fail R5.35; the variables the fixture library sets are ignored', async () => {
  const h = setup({ peerRulesets: 'upgrade' });
  const judge = async () => {
    const c = new Check();
    await prerequisites(c, h.kit.github, PEER, 'private');
    return c.problems;
  };
  h.repo(PEER).variables.push('NIBFIN_MODEL');
  deepEqual(await judge(), []);
  h.repo(PEER).variables.push('NIBFIN_RUNNER', 'NIBFIN_CONTAINER_LIMITS', 'NIBFIN_MEMORY');
  h.repo(PEER).secrets.push('NIBFIN_GITHUB_TOKEN');
  deepEqual(await judge(), [
    'R5.35: o/peer has the Actions Secrets NIBFIN_GITHUB_TOKEN after init, which sets none',
    'R5.35: o/peer has the Actions variables NIBFIN_RUNNER, NIBFIN_CONTAINER_LIMITS, NIBFIN_MEMORY after init, which sets none',
  ]);
});

/** The registration problems with both sandboxes registered, after `change`. */
async function registrationProblems(change: (h: Harness) => void = () => {}, login = 'owner') {
  const h = setup();
  h.nibfin.owner = 'Owner';
  h.nibfin.repos = [EXEC, PEER];
  change(h);
  const c = new Check();
  await checkRegistrations(c, h.kit, login);
  return c.problems;
}

test('both sandboxes are registered with the one Worker of the gh login that this host uses', async () => {
  deepEqual(await registrationProblems(), []);
  const other = 'https://other.workers.dev';
  deepEqual(
    await registrationProblems((h) => {
      const own = h.nibfin.repoStatus;
      h.nibfin.repoStatus = (repo) => (repo === PEER ? { registered: true, registration: { repo, worker: other } } : own(repo));
    }),
    [`R5.56: o/peer is registered with the Worker ${other}, but this host's nibfin-host uses ${WORKER}; every Repository of the account shares one Worker`],
  );
  match((await registrationProblems(undefined, 'someone')).join(), /^R5\.22: status lists no Nibfin Worker of the gh login someone \(Workers listed: \S+ of Owner\)$/);
  deepEqual((await registrationProblems((h) => void (h.nibfin.repos = [EXEC]))).map((p) => p.slice(0, 40)), [
    'R5.22: o/peer is not among the repositor',
    'R5.35: status -R o/peer reports it as no',
  ]);
});

test('a registration status cannot tell is a failure with its error, never read as not registered', async () => {
  const registeredError = { code: 'worker_error', message: 'HTTP 503' };
  const unread = await registrationProblems((h) => void (h.nibfin.repoStatus = () => ({ registeredError })));
  deepEqual(unread, [EXEC, PEER].map((r) => `R5.35: status -R ${r} could not tell whether it is registered: worker_error: HTTP 503`));
  match(
    (await registrationProblems((h) => void (h.nibfin.repoStatus = () => ({})))).join(),
    /could not tell whether it is registered: it reports neither registered nor an error/,
  );
});

test('Secrets and variables compare by name and value without showing a value', () => {
  const before = { secrets: ['A'], variables: new Map([['X', 'v1'], ['Y', '1']]) };
  deepEqual(actionsConfigChanges(before, before), []);
  deepEqual(actionsConfigChanges(before, { secrets: ['B'], variables: new Map([['X', 'v2'], ['Z', '1']]) }), [
    'added the Secret B',
    'removed the Secret A',
    'added the variable Z',
    'removed the variable Y',
    'changed the variable X',
  ]);
});

test('nibfin-host settings ignore busy slots, and an unreadable host is never unchanged', () => {
  const h = setup();
  const read = () => hostSettings(parseHostStatus(JSON.stringify(h.nibfin.status())));
  const idle = read();
  h.nibfin.busy = { scripted: 1 };
  equal(read(), idle);
  match(idle, /^name desk-1a2b3c4d, Worker https:\S+, image \S+, slots scripted 2$/);
  const status = h.nibfin.status() as { host: { nibfinHost: { installed: unknown } } };
  status.host.nibfinHost.installed = null;
  throws(() => hostSettings(parseHostStatus(JSON.stringify(status))), /nibfin-host could not be read/);
});

test('registered hosts ignore online state, and a list that is unreadable or lacks this host is never unchanged', () => {
  const h = setup();
  const read = (change: (w: StatusJson['nibfin']['workers'][number]) => void = () => {}) => {
    const status = h.nibfin.status() as unknown as StatusJson;
    change(status.nibfin.workers[0] as StatusJson['nibfin']['workers'][number]);
    return registeredHosts(parseHostStatus(JSON.stringify(status)));
  };
  h.nibfin.others = [{ name: 'attic', online: true }];
  deepEqual(read(), ['attic', 'desk-1a2b3c4d']);
  h.nibfin.others = [{ name: 'attic', online: false }];
  deepEqual(read(), ['attic', 'desk-1a2b3c4d']);
  throws(() => read((w) => void (w.statusError = UNREAD)), /could not be read from gh nibfin status --json: worker_error: HTTP 503$/);
  throws(() => read((w) => void delete w.hosts), /it reports neither hosts nor an error$/);
  throws(() => read((w) => void w.hosts?.shift()), /nibfin-host desk-1a2b3c4d is not among the hosts .*: attic$/);
  const none = h.nibfin.status() as unknown as StatusJson;
  none.nibfin.workers = [];
  throws(() => registeredHosts(parseHostStatus(JSON.stringify(none))), /does not list the Worker https:\S+ of this host's nibfin-host \(Workers listed: none\)$/);
});

test('an init without Cloudflare must exit 0 and show no Cloudflare login on either stream', () => {
  const judge = (over: Partial<ExecResult>) => {
    const c = new Check();
    checkNoCloudflare(c, 'init --yes', { code: 0, stdout: 'registered', stderr: '', ...over });
    return c.problems;
  };
  deepEqual(judge({}), []);
  const device = judge({ stdout: 'Cloudflare device code: ABCD-1234\nregistered' });
  equal(device.length, 1);
  match(device.join(), /^R5\.36: init --yes shows a Cloudflare login in the line "Cloudflare device code: ABCD-1234"; .*registered$/s);
  match(judge({ stderr: 'Run wrangler login' }).join(), /^R5\.36: .*in the line "Run wrangler login"/);
  deepEqual(judge({ code: 3, stdout: '', stderr: 'boom' }), [
    'R5.36: init --yes, run with no Cloudflare credential, exited 3; init needs no Cloudflare login: boom',
  ]);
});

test('the Worker a sandbox is registered with must be the one the owner\'s gist names', async () => {
  const judge = async (change: (h: Harness) => void = () => {}) => {
    const h = setup();
    h.nibfin.repos = [EXEC];
    recordGist(h);
    change(h);
    const c = new Check();
    await checkGistWorker(c, h.kit, EXEC);
    return c.problems;
  };
  deepEqual(await judge(), []);
  deepEqual(await judge((h) => recordGist(h, `${WORKER}/`)), []);
  const other = 'https://nibfin-1.other.workers.dev';
  deepEqual(await judge((h) => recordGist(h, other)), [
    `R5.89: gh nibfin status -R o/exec --json reports registration.worker ${WORKER}, but workerUrl in nibfin-worker-1.json of the owner's gist is ${other}; init registers with the Worker the gist names`,
  ]);
  match((await judge((h) => void (h.fake.gists = []))).join(), /^R5\.89: worker gist: GET \/gists listed 0 gist\(s\) for owner/);
  deepEqual(await judge((h) => recordGist(h, '')), [
    "R5.89: the owner's gist names no Worker: nibfin-worker-1.json: workerUrl is missing or empty",
  ]);
  match(
    (await judge((h) => void (h.nibfin.repoStatus = () => ({ registeredError: UNREAD })))).join(),
    /^R5\.89: gh nibfin status -R o\/exec --json does not report o\/exec as registered .*: worker_error: HTTP 503$/,
  );
  match((await judge((h) => void (h.nibfin.repoStatus = () => ({})))).join(), /: registered is absent$/);
  match((await judge((h) => void (h.nibfin.repos = []))).join(), /^R5\.89: .*: registered is false$/);
});
