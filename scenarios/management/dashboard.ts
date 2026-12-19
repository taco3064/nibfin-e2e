import type { Running } from '../../src/host/exec.ts';
import type { Scenario } from '../../src/types.ts';
import { redact } from '../dashboard/checks.ts';
import { Check, message, redact as redactTokens, tail } from '../lib/check.ts';
import { allHelp, leafCommands, parseHelp } from '../lib/gh.ts';
import { json } from '../lib/github.ts';
import { readStatusSchema, schemaValidator } from '../lib/schema.ts';

interface ApiCommand {
  path: string;
  api?: string;
  flags?: { name: string; default?: unknown; usage?: unknown }[];
}

/** cobra prints no `(default …)` for zero values, so those compare as empty. */
export function normalDefault(v: unknown): string {
  if (v === undefined || v === null || v === '' || v === false || v === 0 || v === 'false' || v === '0' || v === '[]')
    return '';
  if (Array.isArray(v)) return v.length ? `[${v.join(',')}]` : '';
  return String(v);
}

/**
 * The default cobra printed for a help flag. A trailing `(default …)` that is the end of the flag's own
 * description (the schema's `usage`, which the line ends with) is description text, not a printed default.
 */
function printedDefault(f: { default?: string; line: string }, usage: unknown): string | undefined {
  if (f.default === undefined) return undefined;
  if (typeof usage === 'string') {
    const u = usage.replace(/`([^`]*)`/, '$1').trim();
    if (u && /\(default .+\)$/.test(u) && f.line.endsWith(u)) return undefined;
  }
  return f.default;
}

/** Differences between a command's `--help` flags and its `/api/commands` flags (Proposal R5.23). */
export function flagDiff(helpText: string, api: ApiCommand): string[] {
  const help = parseHelp(helpText).flags;
  const apiFlags = (api.flags ?? []).filter((f) => f.name !== 'help');
  const out: string[] = [];
  const names = (l: { name: string }[]) =>
    l
      .map((f) => f.name)
      .sort()
      .join(', ');
  if (names(help) !== names(apiFlags))
    out.push(`flags in --help [${names(help)}] differ from /api/commands [${names(apiFlags)}]`);
  for (const f of help) {
    const a = apiFlags.find((x) => x.name === f.name);
    const printed = a ? printedDefault(f, a.usage) : undefined;
    if (a && normalDefault(printed) !== normalDefault(a.default)) {
      const note =
        typeof a.usage === 'string' && a.usage.includes('(default')
          ? ` (description in /api/commands: ${JSON.stringify(a.usage.slice(0, 200))})`
          : '';
      out.push(
        `--${f.name} default is ${JSON.stringify(printed ?? '')} in --help and ${JSON.stringify(a.default ?? '')} in /api/commands${note}`,
      );
    }
  }
  return out;
}

/** The parts of a JSON Schema object node that `statusErrorKeys` reads. */
interface ObjectSchema {
  $ref?: unknown;
  $defs?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  required?: unknown;
  oneOf?: unknown[];
  anyOf?: unknown[];
}

/**
 * The top-level keys a status result may carry only to report a failed read: optional properties
 * whose names end in `Error`, on the schema's root object or on any of its `oneOf`/`anyOf`
 * branches (following local `#/$defs/…` references). Sorted, without duplicates.
 */
export function statusErrorKeys(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const root = schema as ObjectSchema;
  const deref = (n: unknown, depth = 0): ObjectSchema | undefined => {
    if (!n || typeof n !== 'object') return undefined;
    const ref = (n as ObjectSchema).$ref;
    if (ref === undefined) return n as ObjectSchema;
    const name = typeof ref === 'string' ? /^#\/\$defs\/(.+)$/.exec(ref)?.[1] : undefined;
    if (name === undefined || depth >= 32) return undefined;
    return deref(root.$defs?.[name.replace(/~1/g, '/').replace(/~0/g, '~')], depth + 1);
  };
  const keys = new Set<string>();
  for (const branch of [root, ...(root.oneOf ?? []), ...(root.anyOf ?? [])]) {
    const node = deref(branch);
    if (!node?.properties) continue;
    const required = Array.isArray(node.required) ? node.required : [];
    for (const k of Object.keys(node.properties)) if (k.endsWith('Error') && !required.includes(k)) keys.add(k);
  }
  return [...keys].sort();
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Names an error key with its code and message as read, or says they are unreadable (Proposal R1.14). */
export function describeError(key: string, value: unknown): string {
  const v = value && typeof value === 'object' ? (value as { code?: unknown; message?: unknown }) : {};
  if (typeof v.code === 'string' && v.code !== '' && typeof v.message === 'string' && v.message !== '')
    return `${key} ${cut(v.code, 100)}: ${cut(v.message, 300)}`;
  let raw: string;
  try {
    raw = JSON.stringify(value) ?? String(value);
  } catch {
    raw = String(value);
  }
  return `${key} (code and message unreadable: ${cut(raw, 200)})`;
}

const asRecord = (r: unknown): Record<string, unknown> =>
  r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : {};

/** The error keys `result` carries, in `errorKeys` order. */
export function errorKeysOn(result: unknown, errorKeys: string[]): string[] {
  const r = asRecord(result);
  return errorKeys.filter((k) => Object.hasOwn(r, k));
}

/**
 * Compares the sorted top-level keys of `status --json` and the Dashboard's status result without
 * the error keys and without `ignore`; `problem` names both remaining key lists when they differ.
 */
export function keyComparison(
  cliKeys: string[],
  dashKeys: string[],
  errorKeys: string[],
  ignore: string[] = [],
): { equal: boolean; problem?: string } {
  const rest = (l: string[]) => l.filter((k) => !errorKeys.includes(k) && !ignore.includes(k)).sort();
  const cli = rest(cliKeys);
  const dash = rest(dashKeys);
  if (cli.join(',') === dash.join(',')) return { equal: true };
  return {
    equal: false,
    problem: `the Dashboard status result has keys [${dash.join(', ')}], status --json [${cli.join(', ')}]`,
  };
}

export type StatusSide = 'status --json' | 'Dashboard';

/** Error keys that `mine` carries and `other` does not. */
const oneSided = (mine: unknown, other: unknown, errorKeys: string[]) => {
  const theirs = errorKeysOn(other, errorKeys);
  return errorKeysOn(mine, errorKeys).filter((k) => !theirs.includes(k));
};

/** Each side whose status result carries an error key the other side's does not; that side is read once more. */
export function sidesToRetry(cliResult: unknown, dashResult: unknown, errorKeys: string[]): StatusSide[] {
  const out: StatusSide[] = [];
  if (oneSided(cliResult, dashResult, errorKeys).length) out.push('status --json');
  if (oneSided(dashResult, cliResult, errorKeys).length) out.push('Dashboard');
  return out;
}

export interface StatusReads {
  cli: unknown;
  dashboard: unknown;
}

export interface StatusKeyVerdict {
  /** A one-sided error key that is still there after the last read: run state, not an R5.20 verdict. */
  runState: string[];
  /** The R5.20 key mismatch, when the keys besides the error keys differ. */
  problem?: string;
  /** Each error seen and its side, for the outcome text. */
  notes: string[];
}

/**
 * Decides the R5.20 key comparison from the first reads and any retried reads. The comparison uses
 * each side's last read. An error key still on only one side is run state; the keys that side lacks
 * next to it (for example `user` beside `userError`) are not compared. An error key on both sides,
 * or one the retry no longer carries, is named in the notes.
 */
export function statusKeyVerdict(o: {
  first: StatusReads;
  retry: Partial<StatusReads>;
  errorKeys: string[];
}): StatusKeyVerdict {
  const { first, retry, errorKeys } = o;
  const last: StatusReads = {
    cli: Object.hasOwn(retry, 'cli') ? retry.cli : first.cli,
    dashboard: Object.hasOwn(retry, 'dashboard') ? retry.dashboard : first.dashboard,
  };
  const sides = [
    { side: 'status --json' as const, key: 'cli' as const, other: 'dashboard' as const },
    { side: 'Dashboard' as const, key: 'dashboard' as const, other: 'cli' as const },
  ];
  const runState: string[] = [];
  const notes: string[] = [];
  const ignore = new Set<string>();
  for (const s of sides) {
    const mine = asRecord(last[s.key]);
    const theirs = asRecord(last[s.other]);
    const retried = Object.hasOwn(retry, s.key);
    if (retried) {
      for (const k of oneSided(first[s.key], first[s.other], errorKeys)) {
        if (!Object.hasOwn(mine, k))
          notes.push(
            `${s.side} first read carried ${describeError(k, asRecord(first[s.key])[k])}; one more read did not`,
          );
      }
    }
    const stuck = oneSided(mine, theirs, errorKeys);
    for (const k of stuck)
      runState.push(`${s.side} carries ${describeError(k, mine[k])}${retried ? ' after one more read' : ''}`);
    if (stuck.length) for (const k of Object.keys(theirs)) if (!Object.hasOwn(mine, k)) ignore.add(k);
  }
  const cliErrors = errorKeysOn(last.cli, errorKeys);
  for (const k of errorKeysOn(last.dashboard, errorKeys).filter((x) => cliErrors.includes(x))) {
    notes.push(
      `both sides carry ${k}: status --json ${describeError(k, asRecord(last.cli)[k])}; Dashboard ${describeError(k, asRecord(last.dashboard)[k])}`,
    );
  }
  const cmp = keyComparison(
    Object.keys(asRecord(last.cli)),
    Object.keys(asRecord(last.dashboard)),
    errorKeys,
    [...ignore],
  );
  return cmp.problem === undefined ? { runState, notes } : { runState, notes, problem: cmp.problem };
}

/**
 * The Dashboard session URL with a proof in its fragment (Proposal R9.26), whatever text precedes it
 * on the same line or an earlier one. The host is captured as printed, so a wrong address fails R5.53 by name.
 */
export const SESSION_URL = /http:\/\/(\[[^\]\s]+\]|[^/:\s]+):(\d+)\/\S*#\S*proof=\S+/;

export interface SessionAddress {
  host: string;
  port: number;
  /** `http://<host>:<port>`, without path or fragment, safe for messages. */
  origin: string;
  proof: string;
}

/** Reads the first session URL in `text`; undefined when there is none or its fragment has no proof. */
export function sessionAddress(text: string): SessionAddress | undefined {
  const m = SESSION_URL.exec(text);
  if (!m) return undefined;
  let proof: string | null;
  try {
    proof = new URLSearchParams(new URL(m[0]).hash.slice(1)).get('proof');
  } catch {
    return undefined;
  }
  if (!proof) return undefined;
  const host = m[1] as string;
  const port = Number(m[2]);
  return { host, port, origin: `http://${host}:${port}`, proof };
}

export const dashboard: Scenario = {
  id: 'dashboard',
  rules: ['R5.20', 'R5.23', 'R5.53'],
  platforms: ['linux'],
  requires: ['nibfin'],
  async run(ctx) {
    const c = new Check();
    const schema = readStatusSchema(ctx.workPath('gh-nibfin'));
    const validate = schemaValidator(schema);
    const errorKeys = statusErrorKeys(schema);
    const help = await allHelp((args) => ctx.ghNibfin(args));
    const leaves = leafCommands(help);
    // Keep every leaf's raw --help text, the dashboard's own included, as samples.
    for (const path of leaves) ctx.sample?.(`help:${path}`, `gh nibfin ${path} --help`, help.get(path) ?? '');
    const commands = leaves.filter((p) => p !== 'dashboard');
    const status = await ctx.ghNibfin(['status', '--json']);
    const statusResult: unknown = json<Record<string, unknown>>(status.stdout, 'status --json');

    let server: Running | undefined;
    let proof: string | undefined;
    let verdict: StatusKeyVerdict | undefined;
    try {
      // The run also registers the child's stop(), so it ends even when this scenario is cut short.
      server = ctx.startGhNibfin(['dashboard', '--no-browser']);
      const m = await server.waitFor(SESSION_URL, 90_000);
      const address = sessionAddress(m[0]);
      if (!address) {
        c.fail('R5.53', 'the Dashboard printed a session URL without a readable proof in its fragment');
        return c.outcome('');
      }
      proof = address.proof;
      if (
        !c.that(
          address.host === '127.0.0.1',
          'R5.53',
          `the Dashboard address is ${address.origin}/, expected http://127.0.0.1:<port>/`,
        )
      ) {
        return c.outcome('');
      }
      const base = address.origin;

      const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
        const res = await fetch(base + path, {
          method,
          headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        ctx.quota?.ghNibfin(text, `gh nibfin dashboard ${method} ${path}`);
        if (!res.ok) throw new Error(`Dashboard ${method} ${path} returned ${res.status}: ${text.slice(0, 200)}`);
        return JSON.parse(text) as unknown;
      };
      const { session } = (await call('POST', '/api/session', { 'X-Nibfin-Proof': proof })) as { session?: string };
      if (!session)
        return { status: 'failed', reason: 'R5.53: the Dashboard returned no session for the printed proof' };
      const auth = { 'X-Nibfin-Session': session };

      const api = ((await call('GET', '/api/commands', auth)) as { commands?: ApiCommand[] }).commands ?? [];
      for (const path of commands) {
        const entry = api.find((a) => a.path === path);
        if (
          !c.that(
            !!entry && typeof entry.api === 'string' && entry.api !== '',
            'R5.20',
            `the Dashboard has no operation for gh nibfin ${path}`,
          ) ||
          !entry
        )
          continue;
        for (const d of flagDiff(help.get(path) ?? '', entry)) c.fail('R5.23', `${path}: ${d}`);
      }

      const planned = (await call('POST', '/api/commands/status/plan', auth, { repo: '' })) as { result?: unknown };
      const errors = validate(planned.result);
      c.that(
        !errors.length,
        'R5.20',
        `the Dashboard status result does not match status.schema.json: ${errors.join('; ')}`,
      );
      // An optional error key on one side only reports a failed read there; that side is read once more.
      const first: StatusReads = { cli: statusResult, dashboard: planned.result };
      const retry: Partial<StatusReads> = {};
      for (const side of sidesToRetry(first.cli, first.dashboard, errorKeys)) {
        if (side === 'status --json')
          retry.cli = json<Record<string, unknown>>((await ctx.ghNibfin(['status', '--json'])).stdout, 'status --json');
        else
          retry.dashboard = (
            (await call('POST', '/api/commands/status/plan', auth, { repo: '' })) as { result?: unknown }
          ).result;
      }
      verdict = statusKeyVerdict({ first, retry, errorKeys });
      if (verdict.problem !== undefined) c.fail('R5.20', verdict.problem);
    } catch (error) {
      const detail = `${message(error)}${server ? ` (server output: ${tail({ stdout: server.output(), stderr: '' }, 300)})` : ''}`;
      c.unjudged('R5.20', redact(detail, proof ? [proof] : []));
    } finally {
      await server?.stop();
    }
    const out = c.outcome(
      `the Dashboard on 127.0.0.1 offers all ${commands.length} commands with the CLI's flags, and its status matches status --json`,
    );
    // Error codes and messages come from gh-nibfin; they are redacted like the scenario's other output.
    const clean = (t: string) => redact(redactTokens(t), proof ? [proof] : []);
    const runState = (verdict?.runState ?? []).map((r) => `run state: ${clean(r)}`);
    const notes = verdict?.notes.length ? `. Errors seen: ${clean(verdict.notes.join('; '))}` : '';
    if (!runState.length) return { ...out, reason: out.reason + notes };
    const reason = [...(out.status === 'failed' ? [out.reason] : []), ...runState].join('; ');
    return { status: 'failed', reason: reason + notes };
  },
};
