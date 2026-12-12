import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { OWNER_PROFILE } from './config.ts';

export type Env = Record<string, string | undefined>;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  /** Written to the child's stdin, then stdin is closed. */
  input?: string;
  /** Adds `GH_TOKEN` (the owner token) to the child's environment. Only for `gh`. */
  ghToken?: string;
  /**
   * Extra variables set after the filter (for example `PATH` or `XDG_DATA_HOME`). A key
   * that is `GH_TOKEN` or `NIBFIN_PROFILE` or starts with `E2E_` throws, so no credential
   * reaches a child this way and no caller can change its profile.
   */
  env?: Record<string, string>;
  /**
   * Called with each complete line of the child's stderr as it arrives (the last partial line
   * at close), while the whole stderr is still returned. For a command that prints a prompt a
   * person must act on before it exits.
   */
  onStderrLine?: (line: string) => void;
  /**
   * Runs the command under a pseudo-terminal (util-linux `script`, Linux only), so a program
   * that asks only on a terminal asks. The harness answers its cursor-position queries, writes
   * `answer` once, on its own, after `after` has matched, every query is answered and the output is quiet, and ends the run (its process group)
   * with code 124 after `timeoutMs`. Every word of the argv must be shell-safe. Output is the
   * raw terminal stream, in `stdout`; `input` is not used.
   */
  terminal?: TerminalRun;
}

export interface TerminalRun {
  answer: string;
  after: RegExp;
  timeoutMs: number;
}

const SHELL_SAFE = /^[A-Za-z0-9._/=@+-]+$/;

/** Joins fixed words into one shell string; a word that is not shell-safe throws. */
export function shellJoin(words: string[]): string {
  for (const w of words) if (!SHELL_SAFE.test(w)) throw new Error(`exec: ${JSON.stringify(w)} is not a shell-safe word`);
  return words.join(' ');
}

/** The terminal's reply to a cursor-position query (`ESC[6n`): row 24, column 1. */
export const CURSOR_REPORT = '\u001b[24;1R';

/** How long the output must stay quiet before the answer is written (well under any run's bound). */
export const ANSWER_SETTLE_MS = 300;

export interface TerminalDriver {
  /** Records a chunk of output; returns the cursor reports to write for its new queries (empty when none). */
  output(chunk: string): string;
  /** True while the answer is not written yet and `after` has matched. */
  pending(): boolean;
  /** True when the answer may be written now: pending, and every query seen is answered. */
  answerDue(): boolean;
  /** Marks the answer as written. */
  answered(): void;
  state(): { queriesSeen: number; repliesWritten: number; answerWritten: boolean };
}

/**
 * What the harness writes into a pseudo-terminal: one cursor report for each cursor-position
 * query the child prints, and the answer once, on its own, after `after` has matched and every
 * query seen so far is answered. A prompt library may read each report with a reader that drops
 * the bytes after it, so the answer is never joined with a report; the caller writes it only
 * after the output has been quiet for a short time.
 */
export function createTerminalDriver(terminal: Pick<TerminalRun, 'answer' | 'after'>): TerminalDriver {
  const after = new RegExp(terminal.after.source, terminal.after.flags.replace(/[gy]/g, ''));
  let seen = '';
  let queries = 0;
  let replies = 0;
  let matched = false;
  let written = false;
  return {
    output(chunk) {
      seen += chunk;
      if (!matched && after.test(seen)) matched = true;
      const total = seen.split('\u001b[6n').length - 1;
      const fresh = total - queries;
      if (fresh <= 0) return '';
      queries = total;
      replies += fresh;
      return CURSOR_REPORT.repeat(fresh);
    },
    pending: () => !written && matched,
    answerDue: () => !written && matched && replies === queries,
    answered() {
      written = true;
    },
    state: () => ({ queriesSeen: queries, repliesWritten: replies, answerWritten: written }),
  };
}

/** Runs the argv under `script` with a pseudo-terminal; see `ExecOptions.terminal`. */
function execTerminal(
  argv: string[],
  options: ExecOptions & { terminal: TerminalRun },
  childVars: Env,
  log: (message: string) => void,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') return reject(new Error('exec: a pseudo-terminal run is Linux only'));
    let command: string;
    try {
      command = shellJoin(argv);
    } catch (error) {
      return reject(error);
    }
    log(`$ ${argv.join(' ')} (under a pseudo-terminal${options.cwd ? `, in ${options.cwd}` : ''})`);
    const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
      cwd: options.cwd,
      env: childVars,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });
    const drive = createTerminalDriver(options.terminal);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const signal = (sig: NodeJS.Signals) => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // the group is gone; fall back to the child itself
        }
      }
      child.kill(sig);
    };
    child.stdin.on('error', () => {});
    const started = Date.now();
    let answeredAfter = 0;
    let settle: NodeJS.Timeout | undefined;
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
      if (done) return;
      const reply = drive.output(d);
      if (reply !== '') child.stdin.write(reply);
      clearTimeout(settle);
      if (!drive.pending()) return;
      settle = setTimeout(() => {
        if (done || !drive.answerDue()) return;
        drive.answered();
        answeredAfter = Date.now() - started;
        child.stdin.write(options.terminal.answer);
      }, ANSWER_SETTLE_MS);
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 3000);
    }, options.terminal.timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(settle);
      reject(new Error(`cannot run script: ${error.message}`));
    });
    child.on('close', (code, sig) => {
      done = true;
      clearTimeout(settle);
      clearTimeout(timer);
      clearTimeout(killTimer);
      child.stdin.destroy();
      if (timedOut) {
        const st = drive.state();
        const answer = st.answerWritten ? `answer written after ${answeredAfter} ms` : 'answer not written';
        stderr += `\ntimed out after ${options.terminal.timeoutMs} ms under a pseudo-terminal; ${answer}; cursor queries seen ${st.queriesSeen}, answered ${st.repliesWritten}\n`;
      }
      resolve({ code: timedOut ? 124 : (code ?? (sig ? 128 : 1)), stdout, stderr });
    });
  });
}

/** Runs one child process from an argv array, never through a shell. */
export type Exec = (argv: string[], options?: ExecOptions) => Promise<ExecResult>;

/** Finds the key a variable is stored under; Windows treats `Path` and `PATH` as one. */
export function envKey(env: Env, name: string, platform = process.platform): string {
  if (platform !== 'win32') return name;
  return Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase()) ?? name;
}

/**
 * The Cloudflare variables no child inherits. The harness uses no Cloudflare credential, but
 * Actions Secrets of these names exist for other uses, and a machine may set them.
 */
const DROPPED_CLOUDFLARE: readonly string[] = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN_PEER'];

/**
 * The environment a child gets: the host environment without any `E2E_*` secret, without
 * the Owner's `NIBFIN_GITHUB_TOKEN`, without inherited Cloudflare variables and
 * without an inherited `GH_TOKEN`. `GH_TOKEN` is set only when the caller passes one, and a
 * Cloudflare variable only when `extra` names it for this one command. Every child gets
 * `NIBFIN_PROFILE` set to the test owner's profile, whatever the person's shell sets, so each of the
 * owner's `gh nibfin` commands uses the staging App and Worker (Proposal R8.29, R8.30). A caller
 * cannot set another; only the peer session exports its own.
 */
export function childEnv(
  env: Env,
  ghToken?: string,
  extra: Record<string, string> = {},
  platform = process.platform,
): Env {
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (upper.startsWith('E2E_') || upper === 'GH_TOKEN' || upper === 'NIBFIN_GITHUB_TOKEN') continue;
    if (upper === 'NIBFIN_PROFILE') continue;
    if (DROPPED_CLOUDFLARE.includes(upper)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    const upper = k.toUpperCase();
    if (upper.startsWith('E2E_') || upper === 'GH_TOKEN' || upper === 'NIBFIN_PROFILE')
      throw new Error(`exec: the variable ${k} cannot be set for a child`);
    out[envKey(out, k, platform)] = v;
  }
  out.NIBFIN_PROFILE = OWNER_PROFILE;
  if (ghToken !== undefined) out.GH_TOKEN = ghToken;
  return out;
}

/**
 * Node 24 refuses to spawn `.cmd` shims such as Windows' `npm` without a shell, so
 * `npm` runs as `node <npm-cli.js>` there.
 */
export function resolveArgv(
  argv: string[],
  env: Env,
  platform = process.platform,
  execPath = process.execPath,
): string[] {
  const [cmd, ...rest] = argv;
  if (cmd !== 'npm' || platform !== 'win32') return argv;
  const cli =
    env[envKey(env, 'npm_execpath', platform)] ?? join(execPath, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return [execPath, cli, ...rest];
}

/** The real process runner over a host environment that callers may extend (for example `PATH`). */
export function createExec(env: Env, log: (message: string) => void): Exec {
  return (argv, options = {}) =>
    new Promise((resolve, reject) => {
      const [cmd, ...args] = resolveArgv(argv, env);
      if (cmd === undefined) return reject(new Error('exec: empty argv'));
      let childVars: Env;
      try {
        childVars = childEnv(env, options.ghToken, options.env);
      } catch (error) {
        return reject(error);
      }
      if (options.terminal) return void execTerminal(argv, { ...options, terminal: options.terminal }, childVars, log).then(resolve, reject);
      log(`$ ${argv.join(' ')}${options.cwd ? ` (in ${options.cwd})` : ''}`);
      const child = spawn(cmd, args, {
        cwd: options.cwd,
        env: childVars,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      let partial = '';
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        stderr += d;
        if (!options.onStderrLine) return;
        const lines = (partial + d).split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) options.onStderrLine(line.replace(/\r$/, ''));
      });
      child.on('error', (error) => reject(new Error(`cannot run ${argv[0]}: ${error.message}`)));
      child.on('close', (code, signal) => {
        if (options.onStderrLine && partial !== '') options.onStderrLine(partial.replace(/\r$/, ''));
        resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(options.input ?? '');
    });
}

/** The error `mustRun` throws for a result that did not exit 0. */
export function failureOf(argv: string[], r: ExecResult, hideStdout = false): Error {
  const out = (r.stderr.trim() || (hideStdout ? '' : r.stdout.trim())).slice(-4000);
  return new Error(`${argv.slice(0, 3).join(' ')} exited ${r.code}: ${out}`);
}

/** Throws with the command's own output when it did not exit 0. */
export async function mustRun(
  exec: Exec,
  argv: string[],
  options?: ExecOptions & { hideStdout?: boolean },
): Promise<ExecResult> {
  const { hideStdout, ...opts } = options ?? {};
  const r = await exec(argv, opts);
  if (r.code !== 0) throw failureOf(argv, r, hideStdout);
  return r;
}

/** A long-running child whose stdout arrives line by line. */
export interface Streaming {
  /** Kills the child; safe to call more than once. */
  stop(): void;
  /** Settles with the exit code once the child has ended (also after `stop`). */
  closed: Promise<number>;
}

/** Starts a long-running child (for example `podman events`) from an argv array, never through a shell. */
export type Stream = (argv: string[], onLine: (line: string) => void) => Streaming;

/** The real streaming runner; the child gets the same filtered environment as `createExec`'s children. */
export function createStream(env: Env, log: (message: string) => void): Stream {
  return (argv, onLine) => {
    const [cmd, ...args] = resolveArgv(argv, env);
    if (cmd === undefined) throw new Error('stream: empty argv');
    log(`$ ${argv.join(' ')} (streaming)`);
    const child = spawn(cmd, args, {
      env: childEnv(env),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onLine(line);
    });
    child.stderr.resume();
    const closed = new Promise<number>((resolve) => {
      child.on('error', () => resolve(127));
      child.on('close', (code, signal) => {
        if (rest.trim()) onLine(rest);
        resolve(code ?? (signal ? 128 : 1));
      });
    });
    return {
      stop: () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      },
      closed,
    };
  };
}

export interface StartOptions {
  cwd?: string;
  /** Adds `GH_TOKEN` (the owner token) to the child's environment. Only for `gh`. */
  ghToken?: string;
  /** Replaces the child's `PATH`, also one in `env`. */
  path?: string;
  /** Extra variables set after the filter, with the same refusals as `ExecOptions.env`. */
  env?: Record<string, string>;
  /** How long `stop()` waits after SIGTERM before SIGKILL (default 5 s). */
  graceMs?: number;
  /** How long `stop()` waits for `close` after SIGKILL (default 5 s). */
  closeMs?: number;
}

/** A child process that runs alongside the caller, for example a server. */
export interface Running {
  /** Everything the child wrote to stdout and stderr so far, interleaved. */
  output(): string;
  /** Resolves with the first match in the output, or rejects with the output's tail after `timeoutMs`. */
  waitFor(pattern: RegExp, timeoutMs: number): Promise<RegExpExecArray>;
  /**
   * Idempotent. SIGTERM to the child's process group, then SIGKILL after the grace period,
   * then waits for `close` up to a bound. Always destroys the child's stdio and unrefs it, so the child cannot
   * keep this process alive even when it ignored both signals.
   */
  stop(): Promise<ExecResult>;
}

/** Starts one long-lived child from an argv array, never through a shell, with the same environment rules as `Exec`. */
export type Start = (argv: string[], options?: StartOptions) => Running;

/** The part of `spawn` that `createStart` uses; tests replace it. */
export type SpawnFn = (
  cmd: string,
  args: string[],
  options: Parameters<typeof spawn>[2],
) => ChildProcessWithoutNullStreams;

const tailOf = (text: string) => text.slice(-2000);

export function createStart(
  env: Env,
  log: (message: string) => void,
  spawnFn: SpawnFn = spawn as unknown as SpawnFn,
): Start {
  return (argv, options = {}) => {
    const [cmd, ...args] = resolveArgv(argv, env);
    if (cmd === undefined) throw new Error('start: empty argv');
    log(`$ ${argv.join(' ')} &${options.cwd ? ` (in ${options.cwd})` : ''}`);
    const base = childEnv(env, options.ghToken, options.env);
    const childEnvironment: Env = {};
    for (const [k, v] of Object.entries(base))
      if (options.path === undefined || k.toUpperCase() !== 'PATH') childEnvironment[k] = v;
    if (options.path !== undefined) childEnvironment[envKey(env, 'PATH')] = options.path;
    // Its own process group, so stop() also reaches what it starts: `gh` runs an extension
    // as a child and does not pass signals on.
    const group = process.platform !== 'win32';
    const child = spawnFn(cmd, args, {
      cwd: options.cwd,
      env: childEnvironment,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: group,
    });
    const signal = (sig: NodeJS.Signals) => {
      if (group && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // the group is gone; fall back to the child itself
        }
      }
      child.kill(sig);
    };
    let stdout = '';
    let stderr = '';
    let all = '';
    let closed: { code: number } | undefined;
    let spawnError: string | undefined;
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const l of [...listeners]) l();
    };
    const closeWaiters = new Set<() => void>();
    child.stdout.setEncoding('utf8').on('data', (d: string) => ((stdout += d), (all += d), notify()));
    child.stderr.setEncoding('utf8').on('data', (d: string) => ((stderr += d), (all += d), notify()));
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      spawnError = `cannot run ${argv[0]}: ${error.message}`;
      notify();
    });
    child.on('close', (code, signal) => {
      closed = { code: code ?? (signal ? 128 : 1) };
      notify();
      for (const w of [...closeWaiters]) w();
    });

    const waitClose = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (closed || spawnError) return resolve(true);
        const done = () => {
          clearTimeout(timer);
          closeWaiters.delete(done);
          resolve(true);
        };
        const timer = setTimeout(() => {
          closeWaiters.delete(done);
          resolve(false);
        }, ms);
        closeWaiters.add(done);
      });

    let stopping: Promise<ExecResult> | undefined;
    const running: Running = {
      output: () => all,
      waitFor(pattern, timeoutMs) {
        return new Promise((resolve, reject) => {
          const check = () => {
            const m = new RegExp(pattern.source, pattern.flags.replace('g', '')).exec(all);
            if (m) return finish(() => resolve(m));
            if (spawnError) return finish(() => reject(new Error(spawnError)));
            if (closed)
              return finish(() =>
                reject(
                  new Error(
                    `${argv.slice(0, 3).join(' ')} exited ${closed?.code} before printing ${pattern}: ${tailOf(all)}`,
                  ),
                ),
              );
          };
          const timer = setTimeout(
            () =>
              finish(() =>
                reject(
                  new Error(
                    `${argv.slice(0, 3).join(' ')} printed no ${pattern} within ${timeoutMs} ms: ${tailOf(all)}`,
                  ),
                ),
              ),
            timeoutMs,
          );
          const finish = (fn: () => void) => {
            clearTimeout(timer);
            listeners.delete(check);
            fn();
          };
          listeners.add(check);
          check();
        });
      },
      stop() {
        stopping ??= (async () => {
          if (!closed && !spawnError) {
            signal('SIGTERM');
            if (!(await waitClose(options.graceMs ?? 5000))) {
              signal('SIGKILL');
              await waitClose(options.closeMs ?? 5000);
            }
          }
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          return { code: closed?.code ?? 137, stdout, stderr };
        })();
        return stopping;
      },
    };
    return running;
  };
}

/**
 * A `Running` whose child is started only once `ready` settles, so a caller that needs a
 * `Running` at once can still wait for something first. Until the start, `output()` is
 * empty and `waitFor` waits for the start before its timeout begins. `stop()` before the
 * start cancels it: the child is never started and the result is code 0 with no output.
 * A throw from `start` surfaces from `waitFor` and `stop`. A rejected `ready` is ignored
 * and the child still starts, since what it waits for is advisory.
 */
export function deferredRunning(ready: Promise<unknown>, start: () => Running): Running {
  let state: 'waiting' | 'cancelled' | { child: Running } | { error: unknown } = 'waiting';
  const started = ready
    .catch(() => undefined)
    .then(() => {
      if (state === 'cancelled') return;
      try {
        state = { child: start() };
      } catch (error) {
        state = { error };
      }
    });
  const child = async (): Promise<Running | undefined> => {
    await started;
    const s = state as typeof state;
    if (s === 'cancelled' || s === 'waiting') return undefined;
    if ('error' in s) throw s.error;
    return s.child;
  };
  return {
    output: () => (typeof state === 'object' && 'child' in state ? state.child.output() : ''),
    async waitFor(pattern, timeoutMs) {
      const c = await child();
      if (!c) throw new Error('the child was stopped before it started');
      return c.waitFor(pattern, timeoutMs);
    },
    async stop() {
      if (state === 'waiting' || state === 'cancelled') {
        state = 'cancelled';
        return { code: 0, stdout: '', stderr: '' };
      }
      const c = await child();
      return c ? c.stop() : { code: 0, stdout: '', stderr: '' };
    },
  };
}
