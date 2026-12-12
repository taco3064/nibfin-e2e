import { deepEqual, equal, match, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { ensureClaudeLogin, hasClaudeLogin } from '../../src/host/login.ts';
import type { HostServices } from '../../src/host/services.ts';
import { fakeExec } from './fakes.ts';

const TOKEN = 'sk-ant-secret-token-value';
const STAT = '0 755\n0 600\n';
const settings = (token: string | undefined) => STAT + JSON.stringify(token === undefined ? {} : { env: { CLAUDE_CODE_OAUTH_TOKEN: token } });

/** A podman whose volume exists (or not) and whose settings.json reads back what was written. */
function podman(opts: { volume: 'exists' | 'missing' | 'error'; token?: string; machine?: { code: number; stderr: string } }) {
  let token = opts.token;
  return fakeExec((argv, o) => {
    const cmd = argv.join(' ');
    if (cmd.startsWith('podman volume exists'))
      return opts.volume === 'exists' ? {} : opts.volume === 'missing' ? { code: 1 } : { code: 125, stderr: 'boom' };
    if (cmd.startsWith('podman machine start')) return opts.machine ?? {};
    if (argv.includes('-i')) {
      token = (JSON.parse(o.input ?? '{}') as { env: { CLAUDE_CODE_OAUTH_TOKEN: string } }).env.CLAUDE_CODE_OAUTH_TOKEN;
      return {};
    }
    if (argv[1] === 'run') return { stdout: settings(token) };
    return {};
  });
}

const hostOf = (exec: HostServices['exec'], env: Record<string, string> = { E2E_CLAUDE_TOKEN: TOKEN }) =>
  ({ exec, env }) as unknown as HostServices;
const names = (calls: { argv: string[] }[]) => calls.map((c) => c.argv.slice(0, 3).join(' '));

test('hasClaudeLogin is false for a missing volume or an empty token, true for a token, and fails on another exit', async () => {
  equal(await hasClaudeLogin(podman({ volume: 'missing' }).exec), false);
  equal(await hasClaudeLogin(podman({ volume: 'exists' }).exec), false);
  equal(await hasClaudeLogin(podman({ volume: 'exists', token: '' }).exec), false);
  equal(await hasClaudeLogin(podman({ volume: 'exists', token: TOKEN }).exec), true);
  await rejects(hasClaudeLogin(podman({ volume: 'error' }).exec), /podman volume exists exited 125: boom/);
});

test('ensureClaudeLogin writes the token when the volume is missing, without stopping the machine', async () => {
  const p = podman({ volume: 'missing' });
  const text = await ensureClaudeLogin(hostOf(p.exec), 'linux');
  match(text ?? '', /settings\.json has the token in env/);
  equal((text ?? '').includes(TOKEN), false);
  equal(names(p.calls).includes('podman machine stop'), false);
  equal(names(p.calls).includes('podman machine start'), false);
  equal(p.calls.some((c) => c.argv.includes('-i')), true);
});

test('ensureClaudeLogin writes nothing when a token is present', async () => {
  const p = podman({ volume: 'exists', token: TOKEN });
  equal(await ensureClaudeLogin(hostOf(p.exec), 'linux'), undefined);
  equal(p.calls.some((c) => c.argv.includes('-i')), false);
});

test('ensureClaudeLogin fails naming the variable or command, never the token', async () => {
  await rejects(ensureClaudeLogin(hostOf(podman({ volume: 'missing' }).exec, {}), 'linux'), /missing environment variable E2E_CLAUDE_TOKEN/);
  await rejects(ensureClaudeLogin(hostOf(podman({ volume: 'error' }).exec), 'linux'), (e: Error) => {
    match(e.message, /podman volume exists exited 125/);
    equal(e.message.includes(TOKEN), false);
    return true;
  });
});

test('on windows ensureClaudeLogin starts the podman machine first, accepts an already running one and never stops it', async () => {
  const running = podman({ volume: 'missing', machine: { code: 125, stderr: 'Error: unable to start "podman-machine-default": already running' } });
  await ensureClaudeLogin(hostOf(running.exec), 'windows');
  deepEqual(names(running.calls).slice(0, 2), ['podman machine start', 'podman volume exists']);
  equal(names(running.calls).includes('podman machine stop'), false);

  const broken = podman({ volume: 'missing', machine: { code: 1, stderr: 'no vm' } });
  await rejects(ensureClaudeLogin(hostOf(broken.exec), 'windows'), /podman machine start exited 1: no vm/);
});
