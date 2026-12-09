import { deepEqual, equal, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dashboard } from '../../scenarios/management/dashboard.ts';
import { statusSchemaPath } from '../../scenarios/lib/schema.ts';
import { ctxFor } from './sim.ts';

const HELP: Record<string, string> = {
  '': 'Usage: gh nibfin\n\nAvailable Commands:\n  dashboard   Open the Dashboard\n  help        Help about any command\n  runner      Manage Runners\n  status      Show status\n',
  runner: 'Usage: gh nibfin runner\n\nAvailable Commands:\n  remove      Remove a Runner\n',
  dashboard: 'Usage: gh nibfin dashboard\n\nFlags:\n      --no-browser   do not open a browser\n',
  'runner remove': 'Usage: gh nibfin runner remove\n',
  status: 'Usage: gh nibfin status\n',
};

test('dashboard: every leaf command --help text is kept as a help sample, the dashboard leaf included', async () => {
  const work = mkdtempSync(join(tmpdir(), 'e2e-help-'));
  const schemaFile = statusSchemaPath(join(work, 'gh-nibfin'));
  mkdirSync(join(schemaFile, '..'), { recursive: true });
  writeFileSync(schemaFile, JSON.stringify({ type: 'object' }));
  const samples: { name: string; source: string; text: string }[] = [];
  const ctx = {
    ...ctxFor(),
    workPath: (...p: string[]) => join(work, ...p),
    ghNibfin: async (args: string[]) => {
      if (args.at(-1) === '--help') return { code: 0, stdout: HELP[args.slice(0, -1).join(' ')] ?? '', stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    },
    // Stops the scenario right after the help was read; samples taken before it stay.
    startGhNibfin: () => {
      throw new Error('stop here');
    },
    sample: (name: string, source: string, text: string) => void samples.push({ name, source, text }),
  };
  await dashboard.run(ctx as never);
  deepEqual(
    samples.map((s) => [s.name, s.source]),
    [
      ['help:dashboard', 'gh nibfin dashboard --help'],
      ['help:runner remove', 'gh nibfin runner remove --help'],
      ['help:status', 'gh nibfin status --help'],
    ],
  );
  equal(samples[1]?.text, HELP['runner remove']);
  ok(samples.every((s) => s.text.length > 0));
});
