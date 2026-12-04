// init-settings over the fake GitHub and a simulated init: what it must leave alone, and the restore.
import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  CI_JOB,
  FLOW_LABELS,
  actionsConfigChanges,
  checkRegistrations,
  hostSettings,
  initSettings,
  prerequisites,
} from '../../scenarios/management/init-settings.ts';
import { Check } from '../../scenarios/lib/check.ts';
import { parseHostStatus } from '../../scenarios/lib/host-status.ts';
import type { FakeRuleset } from '../host/fakes.ts';
import { BASE_TREE, EXEC, PEER, mainFiles, setup } from './kit.ts';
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

/** The scenario after a provisioning init on both sandboxes; `after` runs at the end of each later init. */
function harness(after: (h: Harness, n: number) => void = () => {}) {
  let n = 0;
  const h: Harness = setup({
    peerRulesets: 'upgrade',
    respond: (argv) => {
      if (argv.slice(0, 3).join(' ') !== 'gh nibfin init') return undefined;
      const stdout = simulateInit(h, EXEC);
      after(h, n++);
      return { stdout };
    },
  });
  h.nibfin.owner = 'Owner';
  const base = h.fake.trees.get(BASE_TREE);
  base?.delete('.github/workflows/nibfin-issue.yml');
  base?.set(CI, { mode: '100644', content: 'on: pull_request\n' });
  const commands = [EXEC, PEER].map((name) => ({ args: ['init'], code: 0, stdout: simulateInit(h, name), stderr: '' }));
  const nibfin = { ...h.kit.facts('nibfin'), commands, hostBefore: {} };
  const ctx = { ...ctxFor({ nibfin }), github: h.kit.github, exec: h.kit.exec, ghNibfin: h.kit.ghNibfin };
  const restored = () => {
    const r = h.repo(EXEC);
    equal(r.commits.get(r.branches.get('main') ?? '')?.tree, BASE_TREE);
    deepEqual([...r.branches.keys()], ['main']);
    deepEqual(r.pulls.filter((p) => p.state === 'open'), []);
    equal(r.protection, undefined);
    deepEqual((r.rulesets as FakeRuleset[]).map((x) => [x.name, x.rules]), [['Nibfin', initRules(true)]]);
  };
  return { h, run: async () => initSettings(() => h.kit).run(ctx), restored };
}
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
  match(reason, /R5\.36: init changed nibfin-host from \[.*slots scripted 2\] to \[.*slots scripted 3\]/);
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
  h.repo(PEER).variables.push('NIBFIN_RUNNER');
  h.repo(PEER).secrets.push('NIBFIN_GITHUB_TOKEN');
  deepEqual(await judge(), [
    'R5.35: o/peer has the Actions Secrets NIBFIN_GITHUB_TOKEN after init, which sets none',
    'R5.35: o/peer has the Actions variables NIBFIN_RUNNER after init, which sets none',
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
