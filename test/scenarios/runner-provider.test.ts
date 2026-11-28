import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareFixture } from '../../scenarios/lib/fixture.ts';
import { providerOf, readProviders, requireProvider, setRunnerProvider } from '../../scenarios/lib/runner-env.ts';
import { EXEC, setup } from './kit.ts';

const envOf = (dataHome: string, slot: string) =>
  readFileSync(join(dataHome, 'nibfin', 'runners', slot, '.env'), 'utf8');

test('providerOf reads the last NIBFIN_PROVIDER line and nothing else', () => {
  deepEqual(
    [
      providerOf('A=1\nNIBFIN_PROVIDER=claude\n'),
      providerOf('NIBFIN_PROVIDER=claude\r\nNIBFIN_PROVIDER=scripted\r\n'),
      providerOf('XNIBFIN_PROVIDER=claude\nA=NIBFIN_PROVIDER=x\n'),
    ],
    ['claude', 'scripted', undefined],
  );
});

test('setRunnerProvider writes the provider line, keeps every other line, reads it back and restarts each slot', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  await setRunnerProvider(h.kit, 'scripted', ['claude-1', 'claude-2']);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  equal(envOf(h.dataHome, 'claude-2'), 'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=scripted\n');
  deepEqual(
    h.calls.filter((c) => c.argv[0] === 'systemctl').map((c) => c.argv.join(' ')),
    ['systemctl --user restart nibfin-runner-claude-1.service', 'systemctl --user restart nibfin-runner-claude-2.service'],
  );
  match(h.logs.join('\n'), /Runners claude-1, claude-2 run with NIBFIN_PROVIDER=scripted/);
  // Idempotent: a second call leaves the same text.
  await setRunnerProvider(h.kit, 'scripted', ['claude-1']);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
});

test('setRunnerProvider waits for the Runners it changes to be idle before writing', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  const r1 = h.repo(EXEC).runners[0] as { busy?: boolean };
  r1.busy = true;
  let reads = 0;
  const sleep = h.kit.sleep;
  h.kit.sleep = async (ms) => {
    if (++reads === 2) r1.busy = false;
    await sleep(ms);
  };
  await setRunnerProvider(h.kit, 'scripted', ['claude-1']);
  equal(reads >= 2, true);
  equal(envOf(h.dataHome, 'claude-1'), 'RUNNER_NAME=claude-1\nNIBFIN_PROVIDER=scripted\n');
  // claude-2 was not asked for and keeps its line.
  equal(envOf(h.dataHome, 'claude-2'), 'RUNNER_NAME=claude-2\nNIBFIN_PROVIDER=claude\n');
});

test('requireProvider names every Runner whose .env sets another provider or none', async () => {
  const ok = setup({ runners: 2 });
  await requireProvider(ok.kit, 'scripted');
  const wrong = setup({ runners: 2, provider: 'claude' });
  await rejects(
    requireProvider(wrong.kit, 'scripted'),
    new Error(
      "run state: Runner claude-1's .env has NIBFIN_PROVIDER=claude, expected scripted; Runner claude-2's .env has NIBFIN_PROVIDER=claude, expected scripted (Proposal R8.27)",
    ),
  );
  const none = setup({ runners: 1, provider: null });
  await rejects(
    requireProvider(none.kit, 'scripted'),
    /^Error: run state: Runner claude-1's .env has NIBFIN_PROVIDER=none, expected scripted \(Proposal R8\.27\)$/,
  );
  const gone = setup({ runners: 1 });
  rmSync(join(gone.dataHome, 'nibfin', 'runners', 'claude-1', '.env'));
  await rejects(requireProvider(gone.kit, 'scripted'), /run state: Runner claude-1's \.env .* cannot be read/);
});

test('prepareFixture stops before any write when a Runner is not on the expected provider', async () => {
  const h = setup({ runners: 2, provider: 'claude' });
  await rejects(
    prepareFixture(h.kit, EXEC, { files: [{ path: 'a.txt', content: 'a\n' }] }),
    /run state: Runner claude-1's \.env has NIBFIN_PROVIDER=claude, expected scripted/,
  );
  deepEqual(h.fake.writes, []);
  // A real-AI scenario whose Runners run Claude passes its provider.
  await prepareFixture(h.kit, EXEC, { files: [], provider: 'claude' });
});

test('on Windows the provider is written, read back and restarted inside the podman machine VM, one script each', async () => {
  const scripts: string[] = [];
  let vmEnv = 'RUNNER_NAME=x\nNIBFIN_PROVIDER=claude\n';
  const h = setup({
    runners: 2,
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[0] === 'podman' && argv[2] === 'ssh') {
        const script = argv[4] as string;
        scripts.push(script);
        if (script.includes('sed -i')) vmEnv = 'RUNNER_NAME=x\nNIBFIN_PROVIDER=scripted\n';
        if (script.includes('grep'))
          return {
            stdout: `banner\r\n${['claude-1', 'claude-2'].map((s) => `nibfin-e2e-provider ${s} ${providerOf(vmEnv) === undefined ? '' : `NIBFIN_PROVIDER=${providerOf(vmEnv)}`}`).join('\n')}\n`,
          };
      }
      return undefined;
    },
  });
  h.kit.platform = 'windows';
  deepEqual(
    [...(await readProviders(h.kit, ['claude-1', 'claude-2']))],
    [
      ['claude-1', 'claude'],
      ['claude-2', 'claude'],
    ],
  );
  await setRunnerProvider(h.kit, 'scripted', ['claude-1', 'claude-2']);
  const [, write, , restart] = scripts;
  match(write ?? '', /sed -i '\/\^NIBFIN_PROVIDER=\/d' "\$f"/);
  match(write ?? '', /printf '%s\\n' 'NIBFIN_PROVIDER=scripted' >> "\$f"/);
  match(write ?? '', /\/nibfin\/runners\/"'claude-2'\/\.env/);
  match(restart ?? '', /systemctl --user restart 'nibfin-runner-claude-1\.service' 'nibfin-runner-claude-2\.service'$/);
  equal(
    h.calls.some((c) => c.argv[0] === 'systemctl'),
    false,
  );
  await requireProvider(h.kit, 'scripted');
});

test('on Windows a slot without a provider line reads as none, and an unreadable .env fails naming the slot', async () => {
  let out = '';
  const h = setup({
    runners: 2,
    respond: (argv) => {
      if (argv.join(' ') === 'podman machine inspect')
        return { stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) };
      if (argv[0] === 'podman' && argv[2] === 'ssh') return { stdout: out };
      return undefined;
    },
  });
  h.kit.platform = 'windows';
  // No trailing space after a slot without a provider line; claude-10 must not count for claude-1.
  out = 'nibfin-e2e-provider claude-10 NIBFIN_PROVIDER=claude\nnibfin-e2e-provider claude-1\nnibfin-e2e-provider claude-2 NIBFIN_PROVIDER=scripted\n';
  deepEqual(
    [...(await readProviders(h.kit, ['claude-1', 'claude-2']))],
    [
      ['claude-1', undefined],
      ['claude-2', 'scripted'],
    ],
  );
  out = 'nibfin-e2e-provider claude-1 -\n';
  await rejects(
    readProviders(h.kit, ['claude-1']),
    /^Error: run state: Runner claude-1's \.env cannot be read inside podman machine podman-machine-default$/,
  );
});
