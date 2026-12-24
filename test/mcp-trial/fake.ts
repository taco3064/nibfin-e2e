// A fake staging Worker `/mcp` for the trial's tests; it records the requests it gets.
import { STAGING_WORKER_URL } from '../../src/host/config.ts';

export const TOKEN = 'ghu_appusertokenappusertoken123456';

export const tools = [
  { name: 'whoami', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'publish_apply', inputSchema: { type: 'object', properties: { hash: {} } } },
  { name: 'exclusion', inputSchema: { type: 'object', properties: { yes: {} } } },
  { name: 'request', inputSchema: { type: 'object', properties: { confirm: {} } } },
  { name: 'import_proposal', inputSchema: { type: 'object', properties: { part: {}, yes: {} } } },
  { name: 'pause', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: {} } },
];

export interface Seen {
  method: string;
  params?: Record<string, unknown>;
  authorization: string | null;
}

export function fakeWorker(options: { down?: boolean } = {}) {
  const seen: Seen[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    if (String(input) !== `${STAGING_WORKER_URL}/mcp`) throw new Error(`unexpected URL ${String(input)}`);
    if (options.down) return new Response('unavailable', { status: 503 });
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
    seen.push({
      method: body.method,
      ...(body.params ? { params: body.params } : {}),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    if (body.id === undefined) return new Response(null, { status: 202 });
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'nibfin' },
        capabilities: { tools: { listChanged: false }, resources: {} },
        instructions: 'How to use Nibfin.',
      },
      'tools/list': { tools },
      'tools/call': { content: [{ type: 'text', text: 'answered' }] },
    };
    return Response.json({ jsonrpc: '2.0', id: body.id, result: results[body.method] });
  };
  return { fetch: fetchFn, seen, calls: () => seen.filter((s) => s.method === 'tools/call') };
}
