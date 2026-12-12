// init-settings over the fake GitHub and a simulated init: what it must leave alone, and the restore.
import { deepEqual, doesNotMatch, equal, match, ok, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  CI_JOB,
  FLOW_LABELS,
  actionsConfigChanges,
  checkNoCloudflare,
  checkRegistrations,
  describeInitSteps,
  describeSettingReads,
  hostSettings,
  initSettings,
  initSettingsHold,
  prerequisites,
  readStepLine,
  rebaseOnlyProblems,
  registeredHosts,
} from '../../scenarios/management/init-settings.ts';
import type { ExecResult } from '../../src/host/exec.ts';
import type { RunContext } from '../../src/types.ts';
import { Check } from '../../scenarios/lib/check.ts';
import { remoteReads } from '../../scenarios/lib/waits.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { BASE_TREE, EXEC, PEER, mainFiles, setup } from './kit.ts';
import { WORKER } from './nibfin-host.ts';
import { ctxFor } from './sim.ts';

type Harness = ReturnType<typeof setup>;
const CI = '.github/workflows/ci.yml';
const CONFIG = '.nibfin/settings.json';

/** init's rules for main (Proposal R5.76); `ci` adds the CI job's check, which only the traditional mode with a CI job has (R5.77). */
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
  const files = mainFiles(h, name);
  const setting = files?.get(CONFIG)?.content;
  const waitForCi = setting !== undefined && (JSON.parse(setting) as { waitForCi?: boolean }).waitForCi === true;
  const hasCi = files?.has(CI) ?? false;
  const ci = waitForCi && hasCi;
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
      // In the default mode the Repository's own required checks stay as they are.
      if (r.type === 'required_status_checks' && ci) {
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
  if (!waitForCi) out.push('no required status checks: merges are verified afterwards');
  else out.push(hasCi ? `require status checks ${CI_JOB}` : 'no CI job found');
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
    deepEqual((r.rulesets as FakeRuleset[]).map((x) => [x.name, x.rules]), [['Nibfin', initRules(false)]]);
    equal(mainFiles(h, EXEC)?.has(CONFIG), false);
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
  equal(inits.length, 3);
  for (const { options } of inits) equal(options.env, undefined);
  match(out.reason, INSTALL_NOTE);
  doesNotMatch(out.reason, /: not exercised/);
});

/** The note of R5.36's install link at the end of a reason, when the App covers both sandboxes. */
const INSTALL_NOTE = /; note: R5\.36's install link \(init prints the App's install link when the App does not cover the repository\) was not exercised: the staging App is installed on o\/exec and o\/peer, and the gate cannot uninstall it$/;

test('a sandbox the installation does not cover is run state naming it, without the note', async () => {
  const t = harness();
  t.h.nibfin.repos = [EXEC];
  const { status, reason } = outcome(await t.run());
  equal(status, 'failed');
  match(reason, /run state: o\/peer not covered by the owner's installation, which provisioning's init required: gh nibfin status --json lists for \S+ the repositories o\/exec/);
  doesNotMatch(reason, /install link/);
});

/** The execution sandbox's rulesets in the fake. */
const execRulesets = (h: Harness) => h.repo(EXEC).rulesets as FakeRuleset[];
/** The required_status_checks rule of the first ruleset, added when there is none. */
function checksRule(h: Harness) {
  const rules = (execRulesets(h)[0] as FakeRuleset).rules as NonNullable<FakeRuleset['rules']>;
  let rule = rules.find((r) => r.type === 'required_status_checks');
  if (!rule) {
    rule = { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [] } };
    rules.push(rule);
  }
  return rule.parameters as { strict_required_status_checks_policy: boolean; required_status_checks: { context: string }[] };
}

test('a provisioning init that requires the CI job in the default mode fails R5.76', async () => {
  const t = harness();
  checksRule(t.h).required_status_checks.push({ context: CI_JOB });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.76: o\/exec: the default-branch ruleset after the provisioning init: init requires a status check in the default delivery mode: required_status_checks requires \[test\]/);
});

test('a seeded-ruleset rerun that adds the CI job or drops the seeded check fails R5.76', async () => {
  const added = harness((h, n) => {
    if (n === 0) checksRule(h).required_status_checks.push({ context: CI_JOB });
  });
  match(outcome(await added.run()).reason, /R5\.76: .*ruleset e2e-init-settings: required_status_checks gained .*the CI job test among them; init adds no required check in the default delivery mode/);
  added.restored();
  const dropped = harness((h, n) => {
    if (n === 0) checksRule(h).required_status_checks.length = 0;
  });
  match(outcome(await dropped.run()).reason, /R5\.76: .*required_status_checks lost the seeded \[\{"context":"e2e-init-settings"\}\]/);
  dropped.restored();
});

test('with waitForCi, an init that does not require the CI job fails R5.76 and R7.16, and .nibfin/settings.json is removed', async () => {
  const t = harness((h, n) => {
    if (n !== 1) return;
    equal(mainFiles(h, EXEC)?.get(CONFIG)?.content, '{"waitForCi": true}\n');
    const rules = (execRulesets(h)[0] as FakeRuleset).rules as NonNullable<FakeRuleset['rules']>;
    rules.splice(rules.findIndex((r) => r.type === 'required_status_checks'), 1);
  });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.76: o\/exec after init --yes with waitForCi true on main: init did not add the missing rule: no required_status_checks rule/);
  match(reason, /R7\.16: .*with waitForCi true init requires the CI job test, but the ruleset does not/);
  t.restored();
});

test('with waitForCi, a required check that demands an up-to-date branch fails R5.76', async () => {
  const t = harness((h, n) => {
    if (n === 1) checksRule(h).strict_required_status_checks_policy = true;
  });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.76: .*with waitForCi true on main: required_status_checks strict_required_status_checks_policy is true, expected false/);
  t.restored();
});

test('without a CI workflow in the traditional mode, a required check fails R5.77', async () => {
  const t = harness((h, n) => {
    if (n !== 2) return;
    equal(mainFiles(h, EXEC)?.has(CONFIG), true);
    equal(mainFiles(h, EXEC)?.has(CI), false);
    checksRule(h).required_status_checks.push({ context: CI_JOB });
  });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.77: .*requires \[test\], expected no required status check when init finds no CI job/);
  t.restored();
});

test('a waitForCi step that throws still removes .nibfin/settings.json and restores the ruleset', async () => {
  const t = harness((h, n) => {
    if (n === 1) h.fake.failures.set(`GET /repos/${EXEC}/pulls`, 403);
  });
  await rejects(t.run);
  equal(mainFiles(t.h, EXEC)?.has(CONFIG), false);
  deepEqual(execRulesets(t.h).map((x) => [x.name, x.rules]), [['Nibfin', initRules(false)]]);
});

test('a later init that mentions Cloudflare or fails fails R5.36, and the sandbox is restored', async () => {
  for (const at of [0, 1, 2]) {
    const t = harness((_h, n) => (n === at ? { code: 1, stderr: 'Run wrangler login first' } : undefined));
    const { reason } = outcome(await t.run());
    match(reason, /R5\.36: init --yes on .* exited 1; /);
    match(reason, /R5\.36: init --yes on .* mentions Cloudflare in the line "Run wrangler login first"/);
    match(reason, INSTALL_NOTE);
    t.restored();
  }
});

test('a host init adds at the Worker is named while the restore still runs', async () => {
  const t = harness((h, n) => {
    if (n === 0) h.nibfin.others.push({ name: 'added-1', online: false });
  });
  const { reason } = outcome(await t.run());
  match(reason, /R5\.36: init --yes on o\/exec changed the hosts registered with the Worker in gh nibfin status --json from \[desk-1a2b3c4d\] to \[added-1, desk-1a2b3c4d\]/);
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
  const { reason } = outcome(await t.run());
  match(reason, /R5\.36: the hosts registered with https:\S+ could not be read from gh nibfin status --json: worker_error: HTTP 503/);
  match(reason, /R5\.36: .* changed the nibfin-host settings .*slots scripted 2\] to \[.*slots scripted 3\]/);
  t.restored();
});

test('a later init that opens a pull request fails R5.35 and R5.37, and the restore removes it', async () => {
  for (const at of [0, 1, 2]) {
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
  match(device.join(), /^R5\.36: init --yes mentions Cloudflare in the line "Cloudflare device code: ABCD-1234"; .*registered$/s);
  match(judge({ stderr: 'Run wrangler login' }).join(), /^R5\.36: .*in the line "Run wrangler login"/);
  deepEqual(judge({ code: 3, stdout: '', stderr: 'boom' }), [
    'R5.36: init --yes exited 3; init needs no Cloudflare login: boom',
  ]);
});

/** An Issue as an earlier scenario of the leg leaves it in the execution sandbox. */
const leftIssue = (h: Harness, number: number) =>
  void h.repo(EXEC).issues.push({ number, node_id: `I${number}`, state: 'open', labels: [], comments: [] });
const issueStates = (h: Harness) =>
  h.repo(EXEC).issues.map((i) => [i.number, i.state, (i as { state_reason?: string }).state_reason]);
const inits = (h: Harness) => h.calls.filter((x) => x.argv.join(' ') === 'gh nibfin init --yes').length;

test('open Issues left by earlier scenarios are closed as not planned before each step that writes main', async () => {
  const t = harness((h, n) => {
    // Opened during the waitForCi step, so only the quiesce of the no-CI-job step can close it.
    if (n === 1) leftIssue(h, 498);
  });
  for (const n of [495, 496, 497]) leftIssue(t.h, n);
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  equal(inits(t.h), 3);
  deepEqual(issueStates(t.h), [495, 496, 497, 498].map((n) => [n, 'closed', 'not_planned']));
  t.restored();
});

/** Opens #499 between the quiesce's close and its post-quiesce listing of the `at`-th quiesce. */
function openDuringQuiesce(t: ReturnType<typeof harness>, at: number) {
  const exec = t.h.kit.exec;
  let quiesces = 0;
  t.h.kit.exec = (argv, options) => {
    if (argv[1] === 'ps' && argv.includes('--quiet') && quiesces++ === at) leftIssue(t.h, 499);
    return exec(argv, options);
  };
}

test('an Issue opened after the quiesce close is closed again and the step proceeds', async () => {
  for (const at of [0, 1]) {
    const t = harness();
    openDuringQuiesce(t, at);
    const out = outcome(await t.run());
    equal(out.status, 'passed', out.reason);
    equal(inits(t.h), 3);
    deepEqual(issueStates(t.h), [[499, 'closed', 'not_planned']]);
    t.restored();
  }
});

test('a listing that still shows closed Issues does not stop the step and names them as stale entries', async () => {
  const t = harness();
  leftIssue(t.h, 495);
  const logs: string[] = [];
  const log = t.h.kit.log;
  t.h.kit.log = (line: string) => {
    logs.push(line);
    log(line);
  };
  const github = t.h.kit.github;
  const list = github.list.bind(github);
  // From the second listing on (the post-quiesce one of each step), the lagging listing shows #495 although it is closed.
  let listed = 0;
  github.list = (async (path: string, ...rest: unknown[]) => {
    const got = await (list as (p: string, ...r: unknown[]) => Promise<unknown[]>)(path, ...rest);
    if (path.endsWith('/issues?state=open') && listed++ % 2 === 1) return [...got, { number: 495 }];
    return got;
  }) as typeof github.list;
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  equal(inits(t.h), 3);
  ok(logs.some((l) => /stale listing entry #495 \(state closed/.test(l)), logs.join('\n'));
  t.restored();
});

test('an Issue still open at the deadline stops the step before main is written, naming its state, author and times, and the sandbox is restored', async () => {
  for (const [at, step, ran] of [
    [0, 'the waitForCi step', 1],
    [1, 'the no-CI-job step', 2],
  ] as const) {
    const t = harness();
    openDuringQuiesce(t, at);
    const github = t.h.kit.github;
    const rest = github.rest.bind(github);
    // Something keeps reopening the Issue after every close.
    github.rest = (async (method: string, path: string, ...more: unknown[]) => {
      const got = await (rest as (m: string, p: string, ...r: unknown[]) => Promise<unknown>)(method, path, ...more);
      const issue = t.h.repo(EXEC).issues.find((i) => i.number === 499);
      if (method === 'PATCH' && path.endsWith('/issues/499') && issue) {
        Object.assign(issue, {
          state: 'open',
          state_reason: 'reopened',
          user: { login: 'reopener' },
          created_at: '2026-01-02T03:04:05Z',
          updated_at: '2026-01-02T03:05:06Z',
        });
      }
      return got;
    }) as typeof github.rest;
    await rejects(t.run, (e: Error) => {
      match(e.message, /^o\/exec has open Issue #499 after the quiesce closed the earlier ones and closing them again for 60 s /);
      match(
        e.message,
        /#499 \(state open, state_reason reopened, author reopener, created_at 2026-01-02T03:04:05Z, updated_at 2026-01-02T03:05:06Z, not in the quiesce's listing\)/,
      );
      match(e.message, new RegExp(`${step} writes main past init's ruleset, which needs no Nibfin stage able to merge, so it did not start$`));
      return true;
    });
    equal(inits(t.h), ran);
    t.restored();
  }
});

test('a quiesce that fails ends the step with its own reason, and the sandbox is restored', async () => {
  const t = harness();
  t.h.fake.failures.set(`GET /repos/${EXEC}/actions/runs`, 403);
  await rejects(t.run, /^Error: GitHub GET \/repos\/o\/exec\/actions\/runs\?\S+ returned 403: refused by fake$/);
  equal(inits(t.h), 1);
  t.restored();
});

const DRIFTED = {
  delete_branch_on_merge: true,
  pull_request_creation_policy: 'all',
  allow_rebase_merge: true,
  allow_squash_merge: true,
  allow_merge_commit: true,
};
const HELD = {
  delete_branch_on_merge: false,
  pull_request_creation_policy: 'collaborators_only',
  allow_rebase_merge: true,
  allow_squash_merge: false,
  allow_merge_commit: false,
};

test('settings that read drifted for a few reads and then hold within the window pass, and no read precedes init', async () => {
  let sleeps = 0;
  const t = harness((h, n) => {
    if (n !== 0) return;
    const settings = h.repo(EXEC).settings;
    Object.assign(settings, DRIFTED);
    const sleep = h.kit.sleep;
    h.kit.sleep = async (ms) => {
      await sleep(ms);
      if (++sleeps === 2) Object.assign(settings, HELD);
    };
  });
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  // The first read is taken after init returned and sees the drift; the third one holds.
  equal(sleeps >= 2, true);
});

test('settings that stay drifted fail R4.14, R5.35 and R5.67 with every read and what init said for its steps', async () => {
  const t = harness((h, n) => {
    if (n !== 0) return undefined;
    Object.assign(h.repo(EXEC).settings, DRIFTED);
    return {
      stdout: [
        'started: set pull requests collaborators_only',
        '[confirmed] set delete head branches false: off',
        'allow merge methods: already rebase only',
      ].join('\n'),
    };
  });
  const { reason } = outcome(await t.run());
  for (const rule of ['R4.14', 'R5.35', 'R5.67']) match(reason, new RegExp(`${rule}: .*reads after init: \\[`));
  match(reason, /pull_request_creation_policy is all after init, expected collaborators_only; reads after init: \[/);
  match(reason, /\d s after init exited\): pull_request_creation_policy all, delete_branch_on_merge true, allow_rebase_merge true, allow_squash_merge true, allow_merge_commit true/);
  match(reason, /init's output for PR creation: "started: set pull requests collaborators_only" \(init planned and reported a write\)/);
  match(reason, /init's output for head-branch deletion: "\[confirmed\] set delete head branches false: off" \(init planned no write/);
  match(reason, /init's output for merge methods: "allow merge methods: already rebase only" \(the Worker found it already set/);
  match(reason, /R5\.67: o\/exec: allow_squash_merge is true after init --yes on a drift that re-enabled squash and merge commit, expected false \(rebase merge only\); reads after init/);
});

test('init setting lines are read as already set, a planned write, progress, read-back only or no line', () => {
  equal(readStepLine('set pull requests collaborators_only: already collaborators_only'), 'already set');
  equal(readStepLine('set delete head branches false: from true'), 'planned write');
  equal(readStepLine('done: set pull requests collaborators_only'), 'progress');
  equal(readStepLine('[not confirmed] allow merge methods rebase only: unread (x)'), 'read-back only');
  equal(readStepLine('merge methods: rebase only'), undefined);
  const none = describeInitSteps({ stdout: 'require a pull request, dismiss stale approvals\nrestrict deletions', stderr: 'oops' });
  match(none, /init's output for PR creation: init's output names no such step; /);
  match(none, /init's output was: [^]*oops$/);
  match(none, /init's output for head-branch deletion: init's output names no such step/);
  doesNotMatch(none, /"require a pull request/);
  match(describeInitSteps({ stdout: '', stderr: 'done: allow merge methods rebase only' }), /merge methods: "done: allow merge methods rebase only" \(init planned and reported a write\)/);
  match(describeInitSteps({ stdout: 'set pull requests ghp_' + 'a'.repeat(24), stderr: '' }), /<token>/);
});

test('the read-back helpers judge settings, list reads and keep the provisioning messages', async () => {
  equal(initSettingsHold(HELD), true);
  equal(initSettingsHold({ ...HELD, allow_squash_merge: true }), false);
  deepEqual(rebaseOnlyProblems(HELD, EXEC, 'x'), []);
  deepEqual(rebaseOnlyProblems({ ...HELD, allow_merge_commit: undefined }, EXEC, 'after the provisioning init'), [
    'o/exec: allow_merge_commit is undefined after the provisioning init, expected false (rebase merge only)',
  ]);
  match(describeSettingReads([{ at: 4500, value: DRIFTED }], 1000), /^reads after init: \[1970-01-01T00:00:04\.500Z \(3\.5 s after init exited\): pull_request_creation_policy all,/);
  const h = setup();
  const start = h.kit.now();
  let n = 0;
  const reads = await remoteReads(h.kit, 30_000, 3_000, async () => ++n, (v) => v === 3);
  deepEqual(reads.map((r) => [r.value, r.at - start]), [[1, 0], [2, 3000], [3, 6000]]);
  n = 0;
  const bounded = await remoteReads(h.kit, 9_000, 3_000, async () => ++n, () => false);
  equal(bounded.length, 4);
  equal((await remoteReads(h.kit, 0, 3_000, async () => 1, () => false)).length, 1);
});

/** The message of the failure that ends the scenario. */
async function thrown(run: () => Promise<unknown>): Promise<string> {
  let text = '';
  await rejects(run, (e: Error) => {
    text = e.message;
    return true;
  });
  return text;
}

/** Passes every read of the execution sandbox's repository through `change`. */
function onSettingsReads(h: Harness, change: (data: Record<string, unknown>) => Record<string, unknown>): void {
  const github = h.kit.github;
  const rest = github.rest.bind(github);
  github.rest = (async (method: string, path: string, ...more: unknown[]) => {
    const got = await (rest as (m: string, p: string, ...r: unknown[]) => Promise<{ data: Record<string, unknown> }>)(method, path, ...more);
    return method === 'GET' && path === `/repos/${EXEC}` ? { ...got, data: change(got.data) } : got;
  }) as typeof github.rest;
}

/** Aborts the run during the first pause for which `when` holds. */
function abortDuringPause(h: Harness, when: () => boolean): void {
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    await sleep(ms);
    if (when()) h.abort();
  };
}

const execSettings = (h: Harness) => Object.fromEntries(Object.keys(HELD).map((k) => [k, h.repo(EXEC).settings[k]]));
const SEEDED_KEYS = ['delete_branch_on_merge', 'pull_request_creation_policy', 'allow_squash_merge', 'allow_merge_commit'] as const;

test('seeded settings that read old at first and then hold pass, and init runs only after they read as seeded', async () => {
  let last: Record<string, unknown> = {};
  let beforeInit: Record<string, unknown> | undefined;
  const t = harness((_, n) => {
    if (n === 0) beforeInit = last;
    return undefined;
  });
  t.h.fake.settingsLag.set(EXEC, 2);
  onSettingsReads(t.h, (data) => (last = data));
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  for (const k of SEEDED_KEYS) equal(beforeInit?.[k], DRIFTED[k], k);
  t.restored();
});

for (const key of SEEDED_KEYS) {
  test(`a seeded ${key} that never reads back stops before init, naming the write's answer and each read`, async () => {
    const t = harness();
    onSettingsReads(t.h, (data) => ({ ...data, [key]: HELD[key] }));
    const reason = await thrown(t.run);
    const values = (v: Record<string, unknown>) =>
      `pull_request_creation_policy ${String(v.pull_request_creation_policy)}, delete_branch_on_merge ${String(v.delete_branch_on_merge)}, allow_rebase_merge true, allow_squash_merge ${String(v.allow_squash_merge)}, allow_merge_commit ${String(v.allow_merge_commit)}`;
    ok(
      reason.startsWith(
        `seeding the settings on o/exec did not take: ${key} is ${String(HELD[key])}, expected ${String(DRIFTED[key])}; GitHub answered the settings write with 200: ${values(DRIFTED)}; reads after the write: [`,
      ),
      reason,
    );
    const stale = values({ ...DRIFTED, [key]: HELD[key] });
    equal(reason.split(` s after the write's answer): ${stale}`).length - 1, 11, reason);
    match(reason, /\[\d{4}-\d\d-\d\dT[\d:.]+Z \(0\.0 s after the write's answer\): /);
    match(reason, / \(30\.0 s after the write's answer\): [^;]*\]$/);
    doesNotMatch(reason, /visibility|private|R4\.14|R5\.35|R5\.67|after init/);
    equal(inits(t.h), 0);
    deepEqual(execSettings(t.h), HELD);
    t.restored();
  });
}

test("the restore writes init's settings although reads still show them on a drifted sandbox", async () => {
  const t = harness();
  // Every read after the seeding write still shows the values from before it, which are init's.
  t.h.fake.settingsLag.set(EXEC, undefined);
  const reason = await thrown(t.run);
  match(reason, /^restoring o\/exec after the drift step did not stick: settings not as init set them: /);
  match(reason, /; the step had also failed: seeding the settings on o\/exec did not take: /);
  deepEqual(execSettings(t.h), HELD);
  equal(inits(t.h), 0);
});

test('restored settings that read old at first and then hold pass', async () => {
  const t = harness((h, n) => {
    if (n !== 1) return undefined;
    Object.assign(h.repo(EXEC).settings, DRIFTED);
    h.fake.settingsLag.set(EXEC, 2);
    return undefined;
  });
  const out = outcome(await t.run());
  equal(out.status, 'passed', out.reason);
  deepEqual(execSettings(t.h), HELD);
  t.restored();
});

test('restored settings that never hold are named next to the other leftovers', async () => {
  const t = harness((h, n) => {
    if (n !== 1) return undefined;
    Object.assign(h.repo(EXEC).settings, DRIFTED);
    h.fake.ignoredPatches.set(EXEC, undefined);
    openPull(h, 50);
    h.fake.failures.set(`PATCH /repos/${EXEC}/pulls/50`, 403);
    return undefined;
  });
  const reason = await thrown(t.run);
  match(reason, /^restoring o\/exec after the waitForCi step did not stick: o\/exec: pull request #50 is still open /);
  match(
    reason,
    /; settings not as init set them: delete_branch_on_merge is true, expected false, pull_request_creation_policy is all, expected collaborators_only, allow_squash_merge is true, expected false, allow_merge_commit is true, expected false; GitHub answered the restore's write with 200: pull_request_creation_policy all, delete_branch_on_merge true, allow_rebase_merge true, allow_squash_merge true, allow_merge_commit true; 11 reads over 30\.0 s/,
  );
});

test('an abort while the seeded settings are awaited ends the wait, and the sandbox is still restored', async () => {
  const t = harness();
  t.h.fake.settingsLag.set(EXEC, undefined);
  abortDuringPause(t.h, () => true);
  const reason = await thrown(t.run);
  match(reason, /the settings could not be read back: harness budget of 190 min ran out/);
  match(reason, /; the step had also failed: harness budget of 190 min ran out/);
  equal(inits(t.h), 0);
  deepEqual(execSettings(t.h), HELD);
});

test('an abort while the restored settings are awaited ends the wait and keeps the other leftovers', async () => {
  let restoring = false;
  const t = harness((h, n) => {
    if (n !== 1) return undefined;
    restoring = true;
    Object.assign(h.repo(EXEC).settings, DRIFTED);
    h.fake.ignoredPatches.set(EXEC, undefined);
    openPull(h, 50);
    h.fake.failures.set(`PATCH /repos/${EXEC}/pulls/50`, 403);
    return undefined;
  });
  abortDuringPause(t.h, () => restoring);
  const reason = await thrown(t.run);
  match(reason, /pull request #50 is still open .*; the settings could not be read back: harness budget of 190 min ran out/);
});
