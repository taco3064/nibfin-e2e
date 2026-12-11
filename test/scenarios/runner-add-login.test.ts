// runner-add-login's precondition and cleanup on nibfin-host; the login itself needs the real CLI.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { cleanup, precondition } from '../../scenarios/management/runner-add-login.ts';
import { withFastClock } from '../host/fakes.ts';
import { contextOf, setup } from './kit.ts';

/** A host where the Codex volume exists with `files`, or does not exist. */
function host(volume?: { files: string[] }) {
  const state = { volume };
  const h = setup({
    runners: 4,
    respond: (argv) => {
      const a = argv.join(' ');
      if (a.startsWith('podman volume exists')) return { code: state.volume ? 0 : 1 };
      if (a.startsWith('podman volume rm')) {
        state.volume = undefined;
        return {};
      }
      if (a.startsWith('podman run')) return { stdout: (state.volume?.files ?? []).map((f) => `/v/${f}\n`).join('') };
      return undefined;
    },
  });
  return { h, ctx: contextOf(h) };
}

test('the precondition gives the station and the image nibfin-host runs now, not the one of provisioning', async () => {
  const { h, ctx } = host();
  const digest = `sha256:${'e'.repeat(64)}`;
  h.nibfin.image = `ghcr.io/taco3064/nibfin@${digest}`;
  deepEqual(await precondition(ctx), { slots: new Map([['scripted', 4]]), jobs: { total: 4, auto: false }, digest });
});

test('each unmet precondition names what was read', async () => {
  const cases: [(h: ReturnType<typeof setup>) => void, RegExp, { files: string[] }?][] = [
    [(h) => (h.nibfin.service = 'failed'), /^Error: nibfin-host must be serving before station add codex, but its service is failed; nibfin-host desk-/],
    [(h) => h.nibfin.install({ scripted: 4, codex: 1 }), /^Error: nibfin-host already has codex on its station before station add; /],
    [(h) => (h.nibfin.logins.codex = true), /reports codex logged in; expected codex not logged in/],
    [(h) => delete h.nibfin.logins.codex, /reports codex with no login entry/],
    [(h) => (h.nibfin.image = 'ghcr.io/taco3064/nibfin:main'), /^Error: nibfin-host runs the image ghcr\.io\/taco3064\/nibfin:main, expected /],
    [() => {}, /^Error: the Codex login volume \S+ already holds 1 file\(s\)/, { files: ['auth.json'] }],
  ];
  for (const [change, want, volume] of cases) {
    const { h, ctx } = host(volume);
    change(h);
    await rejects(precondition(ctx), want);
  }
});

const before = { slots: new Map([['scripted', 4]]), jobs: { total: 4, auto: false } };

test('the cleanup removes codex from the station, its login and volume and waits for nibfin-host to serve again', async () => {
  const { h, ctx } = host({ files: [] });
  h.nibfin.install({ scripted: 4, codex: 1 });
  let stops = 0;
  let reads = 0;
  ctx.ghNibfin = async (args) => {
    const r = await h.kit.ghNibfin(args);
    if (args[1] === 'remove') h.nibfin.service = 'activating';
    if (args[0] === 'status' && ++reads === 2) h.nibfin.connect();
    return r;
  };
  deepEqual(await withFastClock(() => cleanup(ctx, before, async () => void stops++)), []);
  equal(stops, 1);
  ok(reads >= 3);
  deepEqual(h.nibfin.slots(), { scripted: 4 });
  const lines = h.calls.map((c) => c.argv.join(' '));
  ok(lines.includes('gh nibfin station remove codex --delete-login --yes'));
  ok(lines.some((l) => l.startsWith('podman volume rm --force')));
  equal(h.fake.writes.length, 0, 'no registration is deleted on GitHub');
});

test('the cleanup names every difference it leaves', async () => {
  const { h, ctx } = host();
  h.nibfin.install({ scripted: 3, claude: 2 });
  h.nibfin.logins.claude = false;
  h.nibfin.service = 'failed';
  const problems = await withFastClock(() => cleanup(ctx, before, async () => {}));
  match(problems[0] ?? '', /^nibfin-host does not serve again: timed out after 300 s waiting for nibfin-host to serve again; nibfin-host desk-.*: service failed/);
  deepEqual(problems.slice(1), [
    'the station has claude, expected it to be absent as before',
    'the station has 5 concurrent jobs (fixed), expected the 4 (fixed) it had before',
    'claude is no longer logged in',
  ]);
});
