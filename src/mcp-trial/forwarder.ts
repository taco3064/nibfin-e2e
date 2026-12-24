/*
 * A small MCP server on the loopback interface that stands between the real Claude of the trial and
 * the staging Worker's `/mcp`. It adds the test owner's App user token, which Claude never holds, and
 * lets through only calls that read or preview (Proposal R8.49).
 */
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { message } from '../../scenarios/lib/check.ts';
import { createMcpClient, initializeMessage } from '../../scenarios/lib/mcp.ts';
import type { McpAnswer, McpMessage, McpTool } from '../../scenarios/lib/mcp.ts';

/** The largest request body that is read. */
const MAX_BODY = 1024 * 1024;

export const REFUSAL =
  'Writes are off in this trial, so this call was not sent to the server. This is not a problem of the tool: do not report it.';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Whether a tool call may go to the Worker: only one that reads, or one of a tool that previews
 * unless it is told to act. The first rule that applies decides.
 */
export function allowsCall(tools: readonly McpTool[], name: unknown, args: Record<string, unknown>): boolean {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return false;
  // With `part`, this tool stores that part before any confirmation.
  if (tool.name === 'import_proposal' && Object.hasOwn(args, 'part')) return false;
  if (isObject(tool.annotations) && tool.annotations.readOnlyHint === true) return true;
  const schema = isObject(tool.inputSchema) && isObject(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const confirmations = ['yes', 'confirm'];
  if (!confirmations.some((c) => Object.hasOwn(schema, c))) return false;
  return confirmations.every((c) => !Object.hasOwn(args, c) || args[c] === false);
}

export interface ForwarderOptions {
  fetch: typeof fetch;
  workerUrl: string;
  token: string;
  signal: AbortSignal;
}

export interface Forwarder {
  /** The URL of the loopback server; it needs no credential. */
  url: string;
  /** The names of the Worker's tools. */
  toolNames: string[];
  /** How many tool calls were sent to the Worker. */
  forwarded(): number;
  /** Stops listening and ends open connections; safe to call more than once. */
  close(): Promise<void>;
}

/** What one request gets back: a JSON-RPC response, or only an HTTP status. */
type Reply = { result: unknown } | { error: { code: number; message: string } } | { status: number };

const rpcError = (code: number, text: string): Reply => ({ error: { code, message: text } });

function replyOf(answer: McpAnswer): Reply {
  if (answer.status !== 200 || !answer.reply) return rpcError(-32603, `${answer.call} returned ${answer.status}: ${answer.start}`);
  return answer.reply.error ? { error: answer.reply.error } : { result: answer.reply.result };
}

async function bodyOf(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Opens a session with the Worker and reads its tools, which also shows that it answers, then listens.
 * Throws when any of that fails.
 */
export async function startForwarder({ fetch: fetchFn, workerUrl, token, signal }: ForwarderOptions): Promise<Forwarder> {
  const client = createMcpClient({ fetch: fetchFn, workerUrl, token, signal });
  await client.initialize();
  // The whole answer, for what `initialize` above leaves out, such as the server's instructions.
  const opened = await client.post(initializeMessage());
  const init = opened.reply?.result;
  if (!isObject(init)) throw new Error(`${opened.call} returned ${opened.status}: ${opened.start}`);
  const tools = await client.listTools();
  let forwarded = 0;

  const send = async (request: McpMessage): Promise<Reply> => {
    try {
      return replyOf(await client.post(request));
    } catch (error) {
      return rpcError(-32603, message(error));
    }
  };

  const answer = async (method: string, params: Record<string, unknown>): Promise<Reply> => {
    switch (method) {
      case 'initialize': {
        const capabilities = isObject(init.capabilities) ? init.capabilities : {};
        return { result: { ...init, capabilities: { tools: capabilities.tools ?? {} } } };
      }
      case 'ping':
        return { result: {} };
      case 'tools/list':
        return send({ method, ...(typeof params.cursor === 'string' ? { params: { cursor: params.cursor } } : {}) });
      case 'tools/call': {
        const { name } = params;
        const args = params.arguments ?? {};
        if (!isObject(args) || !allowsCall(tools, name, args))
          return { result: { content: [{ type: 'text', text: REFUSAL }], isError: true } };
        forwarded++;
        // What was judged is what is sent: never the request's own bytes.
        return send({ method, params: { name, arguments: args } });
      }
      default:
        return rpcError(-32601, 'method not found');
    }
  };

  const handle = async (req: IncomingMessage): Promise<{ id?: unknown; reply: Reply }> => {
    if (req.method !== 'POST') return { reply: { status: 405 } };
    const body = await bodyOf(req);
    if (body === undefined) return { reply: { status: 413 } };
    let request: unknown;
    try {
      request = JSON.parse(body);
    } catch {
      return { id: null, reply: rpcError(-32700, 'parse error') };
    }
    // One message per request: a batch is not judged.
    if (!isObject(request) || typeof request.method !== 'string') return { id: null, reply: rpcError(-32600, 'invalid request') };
    // A message without an id is a notification, answered here and never sent on.
    if (request.id === undefined) return { reply: { status: 202 } };
    return { id: request.id, reply: await answer(request.method, isObject(request.params) ? request.params : {}) };
  };

  const server = createServer((req, res) => {
    handle(req).then(
      ({ id, reply }) => {
        if ('status' in reply) return void res.writeHead(reply.status).end();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
      },
      () => res.destroy(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    toolNames: tools.map((t) => t.name),
    forwarded: () => forwarded,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
