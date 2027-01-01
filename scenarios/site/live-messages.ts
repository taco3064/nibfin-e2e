// Pure judgement of the messages the Live page receives: whether the Worker answered a real check
// and whether the checked time advanced (Proposal R9.44). No browser, no network.
//
// The Worker greets each new connection with stored status (the last `checked`, or the last errors)
// and then the stored snapshot. So a `checked` or `error` answers a check only when it follows the
// first snapshot of its own connection.
import { TOKEN_PATTERN, messageKind } from '../dashboard/checks.ts';
import { redact } from '../lib/check.ts';

/**
 * How long the Live page is watched: two checks at the slowest allowed pace of one every 60 s, and
 * 30 s for the checks themselves. Two answers are needed when the greeting has no `checked` or the
 * first answer repeats its time.
 */
export const WATCH_MS = 150_000;

/** One received message and the number of the connection it came on. */
export interface LiveMessage {
  connection: number;
  data: unknown;
}

export interface LiveMessages {
  snapshot: boolean;
  /** How many `checked` messages answered a check. */
  answers: number;
  /** Whether the last `checked` answer is newer than the first `checked` message, stored or answer. */
  advanced: boolean;
  /** What a failure says was received: the kinds in order, the checked times and the errors. */
  observed: string;
}

const ERROR_TEXT_MAX = 200;

/** A Worker's text as a failure may quote it: tokens hidden before it is shortened. */
function quoted(value: unknown): string {
  if (typeof value !== 'string') return 'none';
  const text = redact(value.replace(new RegExp(TOKEN_PATTERN, 'g'), '<token>')).replace(/\s+/g, ' ');
  return text.length > ERROR_TEXT_MAX ? `${text.slice(0, ERROR_TEXT_MAX)}…` : text;
}

const field = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

/** Judges the messages received within the watch, in the order they came. */
export function judgeMessages(messages: LiveMessage[]): LiveMessages {
  const greeted = new Set<number>();
  const checked: { time: number; answer: boolean }[] = [];
  const errors = new Set<string>();
  for (const { connection, data } of messages) {
    const kind = messageKind(data);
    const answer = greeted.has(connection);
    const mark = answer ? 'answer' : 'stored';
    if (kind === 'snapshot') greeted.add(connection);
    else if (kind === 'checked') {
      const at = field(data, 'at');
      checked.push({ time: typeof at === 'string' ? Date.parse(at) : NaN, answer });
    } else if (kind === 'error') {
      const error = field(data, 'error');
      errors.add(`${mark} ${quoted(field(error, 'code'))}: ${quoted(field(error, 'message'))}`);
    }
  }
  const answers = checked.filter((c) => c.answer);
  const first = checked[0]?.time ?? NaN;
  const last = answers[answers.length - 1]?.time ?? NaN;
  const times = checked.map(
    (c) => `${c.answer ? 'answer' : 'stored'} ${Number.isFinite(c.time) ? new Date(c.time).toISOString() : 'unreadable'}`,
  );
  return {
    snapshot: greeted.size > 0,
    answers: answers.length,
    // A comparison with a time that cannot be read is false.
    advanced: last > first,
    observed: [
      `kinds ${messages.map((m) => messageKind(m.data) ?? 'unknown').join(', ') || 'none'}`,
      `checked times ${times.join(', ') || 'none'}`,
      ...(errors.size ? [`errors ${[...errors].join(', ')}`] : []),
    ].join('; '),
  };
}
