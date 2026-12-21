// The judges of the mcp-anonymous scenario: what the Worker's /mcp answers without sign-in and with an
// invalid token (Proposal R14.32). They keep a broken rule apart from an answer that shows nothing
// about it (an outage, a used-up quota), which must not count against the rule.
import { isDeepStrictEqual } from 'node:util';
import { redact } from '../lib/check.ts';
import type { McpAnswer, McpTool } from '../lib/mcp.ts';

/** What is wrong with an answer. `judged` is false when the answer does not show the rule is broken. */
export interface Finding {
  problem: string;
  judged: boolean;
}

/** JSON-RPC's internal error, which the Worker also answers when its Cloudflare quota is used up. */
const INTERNAL_ERROR = -32603;
/** JSON-RPC's error for a method the server does not support. */
const METHOD_NOT_FOUND = -32601;
/** Where the protected resource metadata of `/mcp` may be (RFC 9728 section 3), the root form included. */
const METADATA_PATHS = ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'];
/** An HTTP token (RFC 9110 section 5.6.2): a scheme or parameter name. */
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";

const shown = (a: McpAnswer): string => {
  const error = a.reply?.error;
  if (error) return `returned ${a.status} with the JSON-RPC error ${error.code}: ${redact(error.message).slice(0, 200)}`;
  return `returned ${a.status}: ${a.start}`;
};

/** A call that is open without sign-in: undefined when it was answered. */
export function judgeOpen(a: McpAnswer): Finding | undefined {
  const notification = a.call.includes(' notifications/');
  const answered = notification
    ? a.status === 202 || (a.status === 200 && a.empty)
    : a.status === 200 && a.reply !== undefined && !a.reply.error;
  if (answered) return undefined;
  const error = a.reply?.error;
  return {
    problem: `${a.call} without sign-in ${shown(a)}; expected an answer`,
    judged: a.status === 401 || a.status === 403 || (error !== undefined && error.code !== INTERNAL_ERROR),
  };
}

/** Whether an answer that is not a 401 shows that the call was let through or wrongly refused. */
function breaksRefusal(a: McpAnswer): boolean {
  if (a.reply?.error?.code === INTERNAL_ERROR) return false;
  if (a.status === 408 || a.status === 429) return false;
  return (a.status >= 200 && a.status < 300) || (a.status >= 400 && a.status < 500);
}

/** The challenges of a `WWW-Authenticate` field: each scheme with its parameters, names in lower case. */
function challenges(field: string): { scheme: string; params: Map<string, string> }[] {
  // The list items: the commas inside a quoted value do not split.
  const items = field.match(/(?:"(?:\\.|[^"\\])*"|[^,"])+/g) ?? [];
  const found: { scheme: string; params: Map<string, string> }[] = [];
  const param = new RegExp(`^(${TOKEN})\\s*=\\s*(.*)$`);
  const start = new RegExp(`^(${TOKEN})(?:\\s+(.*))?$`);
  for (const item of items.map((i) => i.trim())) {
    let rest = item;
    if (!param.test(item)) {
      const [, scheme, after] = start.exec(item) ?? [];
      if (scheme === undefined) continue;
      found.push({ scheme: scheme.toLowerCase(), params: new Map() });
      rest = after ?? '';
    }
    const [, name, value] = param.exec(rest) ?? [];
    if (name === undefined || value === undefined) continue;
    const quoted = /^"((?:\\.|[^"\\])*)"$/.exec(value)?.[1];
    found.at(-1)?.params.set(name.toLowerCase(), quoted === undefined ? value : quoted.replace(/\\(.)/g, '$1'));
  }
  return found;
}

/** Whether a `Bearer` challenge names the protected resource metadata on the Worker's origin. */
export function namesMetadata(field: string, workerUrl: string): boolean {
  return challenges(field).some(({ scheme, params }) => {
    const url = params.get('resource_metadata');
    if (scheme !== 'bearer' || url === undefined || !URL.canParse(url)) return false;
    const u = new URL(url);
    return u.origin === new URL(workerUrl).origin && METADATA_PATHS.includes(u.pathname);
  });
}

/**
 * A call that needs sign-in, made without it: a 401 whose challenge leads to the sign-in metadata and,
 * as no token was sent, does not mark one as invalid. Only the challenge is read, not the body.
 */
export function judgeRefused(a: McpAnswer, workerUrl: string): Finding | undefined {
  const expected = 'expected 401 with `WWW-Authenticate: Bearer` and the protected resource metadata URL';
  if (a.status !== 401) return { problem: `${a.call} without sign-in ${shown(a)}; ${expected}`, judged: breaksRefusal(a) };
  const field = a.wwwAuthenticate ?? '';
  const named = namesMetadata(field, workerUrl);
  const marked = challenges(field).some(({ scheme, params }) => scheme === 'bearer' && params.get('error') === 'invalid_token');
  if (named && !marked) return undefined;
  const got = a.wwwAuthenticate === undefined ? 'no WWW-Authenticate' : `WWW-Authenticate "${field.slice(0, 200)}"`;
  const wrong = [...(named ? [] : [expected]), ...(marked ? ['error="invalid_token" is not expected when no token was sent'] : [])];
  return { problem: `${a.call} without sign-in returned 401 with ${got}; ${wrong.join('; ')}`, judged: true };
}

/**
 * A method the server does not support: only the JSON-RPC error method not found passes, signed in or
 * not. Signed in, a 401 or 403 says the token was not accepted, which shows nothing about the method.
 */
export function judgeUnsupported(a: McpAnswer, signedIn: boolean): Finding | undefined {
  const reply = a.status === 200 ? a.reply : undefined;
  if (reply?.error?.code === METHOD_NOT_FOUND) return undefined;
  return {
    problem:
      `${a.call} ${signedIn ? 'with the App user token' : 'without sign-in'} ${shown(a)}; ` +
      `expected the JSON-RPC error ${METHOD_NOT_FOUND} (method not found)`,
    judged: reply ? reply.error?.code !== INTERNAL_ERROR : !signedIn && (a.status === 401 || a.status === 403),
  };
}

/** The array a resources method answers with, by its name in the result. */
export type ResourceField = 'resources' | 'resourceTemplates' | 'contents';

/** The array of a resources method's answer; undefined when the answer has none. */
export function listed(a: McpAnswer, field: ResourceField): unknown[] | undefined {
  const result = a.status === 200 ? a.reply?.result : undefined;
  const value = result !== null && typeof result === 'object' ? (result as Record<string, unknown>)[field] : undefined;
  return Array.isArray(value) ? value : undefined;
}

/** Whether `resources/read` was answered with a JSON-RPC error that is not the server's own failure. */
function readRefused(a: McpAnswer): boolean {
  const error = a.status === 200 ? a.reply?.error : undefined;
  return error !== undefined && error.code !== INTERNAL_ERROR;
}

/**
 * A resources method without sign-in, before it is compared: undefined when the signed-in call can tell
 * whether the answer is right. That includes a refusal of the resource that `resources/read` asked for,
 * which the signed-in call may get too; method not found refuses the method itself.
 */
export function judgeResource(a: McpAnswer, field: ResourceField): Finding | undefined {
  if (field === 'contents' && readRefused(a) && a.reply?.error?.code !== METHOD_NOT_FOUND) return undefined;
  const finding = judgeOpen(a);
  if (finding) return finding;
  if (listed(a, field)) return undefined;
  return { problem: `${a.call} without sign-in returned no ${field} array: ${a.start}`, judged: false };
}

/**
 * The answers of one resources method without sign-in and signed in. `'refused'` when the signed-in
 * `resources/read` was refused, so there are no contents to compare. A judged finding is a difference.
 */
export function compareResource(open: McpAnswer, signed: McpAnswer, field: ResourceField): Finding | 'refused' | undefined {
  if (field === 'contents' && readRefused(signed)) return 'refused';
  const theirs = listed(signed, field);
  if (!theirs)
    return {
      problem: `${signed.call} with the App user token ${shown(signed)}; it has no ${field} array to compare with`,
      judged: false,
    };
  if (isDeepStrictEqual(listed(open, field), theirs)) return undefined;
  return {
    problem:
      `${open.call} without sign-in answered differently from the signed-in call: without sign-in it ` +
      `${shown(open)}; with the App user token it ${shown(signed)}`,
    judged: true,
  };
}

/** Any call with an invalid token: only the 401 status is judged. */
export function judgeInvalid(a: McpAnswer): Finding | undefined {
  if (a.status === 401) return undefined;
  return { problem: `${a.call} with an invalid token ${shown(a)}; expected 401`, judged: breaksRefusal(a) };
}

/** A tool without its in-chat card link, which the Worker adds only while it can read the card's view. */
function withoutCardLink(tool: McpTool): McpTool {
  const { _meta: meta, ...bare } = tool;
  if (meta === null || typeof meta !== 'object' || !('ui' in meta)) return tool;
  const rest: Record<string, unknown> = { ...meta };
  delete rest.ui;
  return { ...bare, name: tool.name, ...(Object.keys(rest).length ? { _meta: rest } : {}) };
}

/**
 * The differences between the tool lists without sign-in and signed in, by tool name whatever the
 * order; `linksOnly` is true when the lists differ in card links and in nothing else.
 */
export function compareTools(anonymous: McpTool[], signedIn: McpTool[]): { problems: string[]; linksOnly: boolean } {
  const problems: string[] = [];
  const byName = (tools: McpTool[], which: string): Map<string, McpTool> => {
    const map = new Map<string, McpTool>();
    const twice = new Set<string>();
    for (const tool of tools) {
      if (map.has(tool.name)) twice.add(tool.name);
      map.set(tool.name, tool);
    }
    if (twice.size) problems.push(`tools/list ${which} names ${[...twice].join(', ')} more than once`);
    return map;
  };
  const open = byName(anonymous, 'without sign-in');
  const signed = byName(signedIn, 'with the App user token');
  const missing = [...signed.keys()].filter((name) => !open.has(name));
  if (missing.length) problems.push(`tools/list without sign-in lacks ${missing.join(', ')}, which the signed-in list names`);
  const extra = [...open.keys()].filter((name) => !signed.has(name));
  if (extra.length) problems.push(`tools/list without sign-in names ${extra.join(', ')}, which the signed-in list lacks`);
  const differing: string[] = [];
  let links = false;
  for (const [name, tool] of open) {
    const other = signed.get(name);
    if (!other || isDeepStrictEqual(tool, other)) continue;
    if (isDeepStrictEqual(withoutCardLink(tool), withoutCardLink(other))) links = true;
    else differing.push(name);
  }
  if (differing.length) problems.push(`tools/list without sign-in defines ${differing.join(', ')} differently from the signed-in list`);
  return { problems, linksOnly: links && !problems.length };
}
