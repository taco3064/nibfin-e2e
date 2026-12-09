// The dashboard scenario's --help parsing and R5.23 flag comparison on recorded leaf --help texts.
import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { leafCommands, parseHelp } from '../../scenarios/lib/gh.ts';
import { flagDiff } from '../../scenarios/management/dashboard.ts';
import { realSamples } from '../fixtures/real/load.ts';

const real = realSamples('dashboard');
const help = new Map(real.samples.filter((s) => s.name.startsWith('help:')).map((s) => [s.name.slice('help:'.length), s.text]));
const runnerAdd = real.get('help:runner add').text;

/**
 * Not a recorded sample: the `/api/commands` entry of `runner add`, written from gh-nibfin's flag
 * definitions (taco3064/gh-nibfin@db6b971 internal/cmd/root.go and schema.go: `Default: f.DefValue`,
 * `Usage: f.Usage`; DefaultRunnerAddCount is 2 in internal/op/op.go). An int flag's DefValue is its
 * number as text and an optional flag's is its zero value.
 */
const API = {
  path: 'runner add',
  flags: [
    { name: 'code', default: '', usage: 'one-time host registration code of the --worker owner' },
    { name: 'count', default: '2', usage: 'number of Runners' },
    { name: 'org', default: '', usage: "register with this organization's Nibfin Worker (you are an active member)" },
    {
      name: 'verification-slots',
      default: '',
      usage: "verification slots of this host's nibfin-host, apart from Runners (default 1 on a new host; without the flag the current count is kept)",
    },
    { name: 'worker', default: '', usage: "the organization's Nibfin Worker URL" },
  ],
};

test('real help: every recorded leaf text parses with no subcommands, and is a leaf', () => {
  ok(help.size > 0);
  for (const [path, text] of help) deepEqual(parseHelp(text).commands, [], path);
  deepEqual(leafCommands(help).sort(), [...help.keys()].sort());
});

test("real help: a flag description's (default …) is kept apart from cobra's printed default", () => {
  const { flags } = parseHelp(runnerAdd);
  const slots = flags.find((f) => f.name === 'verification-slots');
  ok(slots?.default?.startsWith('1 on a new host'), 'the description text is read as the trailing default text');
  equal(flags.find((f) => f.name === 'count')?.default, '2');
});

test('real help: flagDiff finds no difference to the API flags, and still finds a real one', () => {
  deepEqual(flagDiff(runnerAdd, API), []);
  const changed = { ...API, flags: API.flags.map((f) => (f.name === 'count' ? { ...f, default: '3' } : f)) };
  const out = flagDiff(runnerAdd, changed);
  equal(out.length, 1);
  ok(out[0]?.startsWith('--count default is "2" in --help and "3" in /api/commands'), out[0]);
});
