/*
 * The client the scenarios use for the staging Worker's MCP tools (Proposal R14.27, R8.15): JSON-RPC
 * over Streamable HTTP on `POST /mcp`, with a Nibfin App user token as the Bearer, or without an
 * Authorization header for what the Worker serves without sign-in (R14.32). A token goes only into
 * that header: every error and returned value has it taken out.
 */
import { redact } from './check.ts';
import { isWorkersDevOrigin, lowestCause } from './worker-live.ts';

const TIMEOUT_MS = 60_000;
/** The MCP protocol version the client asks for. */
const PROTOCOL_VERSION = '2025-06-18';
/** The most pages of `tools/list` that are followed. */
const MAX_TOOL_PAGES = 20;

export interface McpClientOptions {
  fetch: typeof fetch;
  /** The bare origin of a `workers.dev` Worker. */
  workerUrl: string;
  /** Null sends no Authorization header. */
  token: string | null;
  signal?: AbortSignal;
  /** The time one call may take, answer included. */
  timeoutMs?: number;
}

/** One JSON-RPC message without its `jsonrpc` and `id`; a `notifications/…` method is sent without an id. */
export interface McpMessage {
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcError {
  code: number;
  message: string;
}

/** What one POST to `/mcp` answered. */
export interface McpAnswer {
  /** The call, as failures name it. */
  call: string;
  status: number;
  /** The start of the answer, as failures quote it. */
  start: string;
  /** True when the answer had no body. */
  empty: boolean;
  /** The JSON-RPC response to a request answered with 200. */
  reply?: { result?: unknown; error?: RpcError };
  sessionId?: string;
  /** The `WWW-Authenticate` header, when the answer had one. */
  wwwAuthenticate?: string;
}

/**
 * A call that was answered, but with a status, a JSON-RPC error or a refused notification that the
 * client does not accept; a scenario can judge the answer it carries.
 */
export class McpAnswerError extends Error {
  readonly answer: McpAnswer;

  constructor(message: string, answer: McpAnswer) {
    super(message);
    this.answer = answer;
  }
}

/** What one `tools/call` answered: the tool's result, or the JSON-RPC error. */
export interface McpToolAnswer {
  call: string;
  status: number;
  start: string;
  /** True for a tool refusal and for a JSON-RPC error. */
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  /** The text parts of the result, or the message of the JSON-RPC error. */
  text: string;
  error?: RpcError;
}

export interface McpTool {
  name: string;
  [field: string]: unknown;
}

export interface McpServer {
  protocolVersion: string;
  serverInfo: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function initializeMessage(): McpMessage {
  return {
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'nibfin-e2e', version: '1.0.0' } },
  };
}

/** The JSON-RPC response to request `id` in `value`; undefined when `value` is something else. */
function replyTo(value: unknown, id: number): McpAnswer['reply'] {
  if (!isObject(value) || value.jsonrpc !== '2.0' || value.id !== id || 'result' in value === 'error' in value) return undefined;
  if ('result' in value) return { result: value.result };
  const error = isObject(value.error) ? value.error : {};
  return { error: { code: Number(error.code), message: String(error.message) } };
}

/** The data of one server-sent event: its `data:` lines, joined. */
function eventData(event: string): string {
  return event
    .split(/\r\n|\r|\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
    .join('\n');
}

export function createMcpClient({ fetch: fetchFn, workerUrl, token, signal, timeoutMs = TIMEOUT_MS }: McpClientOptions) {
  let lastId = 0;
  let session: { protocolVersion?: string; sessionId?: string } = {};

  async function post(message: McpMessage, { bearer = token ?? undefined }: { bearer?: string } = {}): Promise<McpAnswer> {
    if (!isWorkersDevOrigin(workerUrl))
      throw new Error(`"${workerUrl}" is not the bare URL of a workers.dev Worker; POST /mcp was not sent`);
    const tool = message.method === 'tools/call' ? ` ${String(message.params?.name)}` : '';
    const call = `POST /mcp ${message.method}${tool}`;
    const hide = (text: string): string => [token, bearer].filter((s): s is string => !!s).reduce((t, secret) => t.split(secret).join('<token>'), text);
    // The token is taken out before the cut, so no part of it is left.
    const startOf = (text: string): string => redact(hide(text)).trim().slice(0, 200) || 'an empty body';
    const id = message.method.startsWith('notifications/') ? undefined : ++lastId;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'nibfin-e2e',
    };
    if (bearer !== undefined) headers.Authorization = `Bearer ${bearer}`;
    if (message.method !== 'initialize') {
      if (session.protocolVersion !== undefined) headers['MCP-Protocol-Version'] = session.protocolVersion;
      if (session.sessionId !== undefined) headers['Mcp-Session-Id'] = session.sessionId;
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    // No error keeps its cause: fetch's own message can quote a header, and with it the token.
    const failure = (what: string, error: unknown): unknown =>
      signal?.aborted ? signal.reason : new Error(`${call} ${what}: ${startOf(lowestCause(error))}`);

    let res: Response;
    try {
      res = await fetchFn(new URL('/mcp', workerUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), ...message }),
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      throw failure('got no response', error);
    }
    const { status } = res;
    const sessionId = res.headers.get('mcp-session-id') ?? undefined;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    const challenge = res.headers.get('www-authenticate');
    const unreadable = `returned ${status} but the answer could not be read`;
    const answer = (text: string, reply?: McpAnswer['reply']): McpAnswer => ({
      call,
      status,
      start: startOf(text),
      empty: text.trim() === '',
      ...(reply ? { reply } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(challenge === null ? {} : { wwwAuthenticate: redact(hide(challenge)) }),
    });
    const parse = (json: string): unknown => {
      try {
        return JSON.parse(hide(json)) as unknown;
      } catch {
        return undefined;
      }
    };

    if (status === 200 && id !== undefined && type === 'text/event-stream') {
      // The stream may stay open after the response, so it is read only up to that event.
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let seen = '';
      let pending = '';
      for (;;) {
        let chunk;
        try {
          chunk = await reader?.read();
        } catch (error) {
          throw failure(`${unreadable} (${startOf(seen)})`, error);
        }
        if (!chunk || chunk.done) break;
        const text = decoder.decode(chunk.value, { stream: true });
        seen += text;
        pending += text;
        const events = pending.split(/\r\n\r\n|\n\n|\r\r/);
        pending = events.pop() ?? '';
        for (const event of events) {
          const reply = replyTo(parse(eventData(event)), id);
          if (!reply) continue;
          await reader?.cancel().catch(() => {});
          return answer(seen, reply);
        }
      }
      throw new Error(`${call} returned 200 with an event stream without the response: ${startOf(seen)}`);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (error) {
      throw failure(unreadable, error);
    }
    if (status !== 200 || id === undefined) return answer(text);
    if (type !== 'application/json') throw new Error(`${call} returned 200 with the content type "${startOf(type ?? '')}": ${startOf(text)}`);
    const reply = replyTo(parse(text), id);
    if (!reply) throw new Error(`${call} returned 200 without the JSON-RPC response: ${startOf(text)}`);
    return answer(text, reply);
  }

  /** The JSON-RPC response of a 200 answer; any other answer throws. */
  function replied(a: McpAnswer): NonNullable<McpAnswer['reply']> {
    if (a.status !== 200 || !a.reply) throw new McpAnswerError(`${a.call} returned ${a.status}: ${a.start}`, a);
    return a.reply;
  }

  /** The result object of a request; a JSON-RPC error throws. */
  function resultOf(a: McpAnswer): Record<string, unknown> {
    const { result, error } = replied(a);
    if (error)
      throw new McpAnswerError(`${a.call} returned 200 with the JSON-RPC error ${error.code}: ${redact(error.message).slice(0, 200)}`, a);
    if (!isObject(result)) throw new Error(`${a.call} returned 200 without a result object: ${a.start}`);
    return result;
  }

  return {
    post,

    /** Opens a session: `initialize`, then `notifications/initialized`. */
    async initialize(): Promise<McpServer> {
      session = {};
      const a = await post(initializeMessage());
      const { protocolVersion, serverInfo } = resultOf(a);
      if (typeof protocolVersion !== 'string') throw new Error(`${a.call} returned 200 without a protocolVersion: ${a.start}`);
      session = { protocolVersion, sessionId: a.sessionId };
      const n = await post({ method: 'notifications/initialized' });
      if (n.status !== 202 && !(n.status === 200 && n.empty))
        throw new McpAnswerError(`${n.call} returned ${n.status}: ${n.start}`, n);
      return { protocolVersion, serverInfo };
    },

    /** Every tool of the server, following `nextCursor`. */
    async listTools(): Promise<McpTool[]> {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const a = await post({ method: 'tools/list', ...(cursor === undefined ? {} : { params: { cursor } }) });
        const result = resultOf(a);
        const listed: unknown = result.tools;
        if (!Array.isArray(listed) || !listed.every((t) => isObject(t) && typeof t.name === 'string'))
          throw new Error(`${a.call} returned 200 without a list of named tools: ${a.start}`);
        tools.push(...(listed as McpTool[]));
        if (typeof result.nextCursor !== 'string') return tools;
        cursor = result.nextCursor;
      }
      throw new Error(`POST /mcp tools/list named a next page after ${MAX_TOOL_PAGES} pages`);
    },

    /** Calls one tool. A refusal and a JSON-RPC error are returned, for the caller to judge. */
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolAnswer> {
      const a = await post({ method: 'tools/call', params: { name, arguments: args } });
      const { error } = replied(a);
      const base = { call: a.call, status: a.status, start: a.start };
      if (error) return { ...base, isError: true, text: error.message, error };
      const result = resultOf(a);
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        ...base,
        isError: result.isError === true,
        ...(isObject(result.structuredContent) ? { structuredContent: result.structuredContent } : {}),
        text: content.flatMap((part) => (isObject(part) && typeof part.text === 'string' ? [part.text] : [])).join('\n'),
      };
    },
  };
}
