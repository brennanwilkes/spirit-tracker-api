// The part of MCP that a stateless, tools-only server needs: one JSON-RPC message per POST, answered as plain JSON.
// Serves the 2026-07-28 revision (no handshake, version in every request) and the older ones that start with `initialize`.

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SUPPORTED = [MODERN, ...LEGACY];
const MAX_BODY = 256 * 1024;

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo';

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

export type ToolDef = {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false };
};

export type McpServer = {
  info: { name: string; title: string; version: string };
  instructions: string;
  tools: ToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
};

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const failure = (status: number, id: unknown, code: number, message: string, data?: unknown): Response =>
  reply(status, { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

/** Mcp-Name may arrive as =?base64?…?= when it is not plain ASCII. */
function headerValue(raw: string): string {
  const m = /^=\?base64\?(.*)\?=$/.exec(raw);
  return m === null ? raw : new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
}

export async function handleMcp(req: Request, server: McpServer): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return failure(413, null, -32600, 'Request too large');
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return failure(400, null, -32700, 'Parse error');
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return failure(400, null, -32600, 'Expected one JSON-RPC request');
  }
  if (msg.id === undefined) return new Response(null, { status: 202 });

  const id = msg.id;
  const params = msg.params ?? {};
  if (typeof params !== 'object' || Array.isArray(params)) return failure(400, id, -32602, 'params must be an object');

  const headerVersion = req.headers.get('MCP-Protocol-Version');
  const bodyVersion = params._meta?.[VERSION_KEY];
  const modern = headerVersion === MODERN || bodyVersion !== undefined;
  if (modern) {
    const requested = bodyVersion ?? headerVersion;
    if (!SUPPORTED.includes(requested)) return failure(400, id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested });
    const name = req.headers.get('Mcp-Name');
    let mismatch: string | null = null;
    if (headerVersion !== bodyVersion) mismatch = 'MCP-Protocol-Version';
    else if (req.headers.get('Mcp-Method') !== msg.method) mismatch = 'Mcp-Method';
    else if (msg.method === 'tools/call' && (name === null || headerValue(name) !== params.name)) mismatch = 'Mcp-Name';
    if (mismatch !== null) return failure(400, id, -32020, `Header mismatch: ${mismatch} is missing or differs from the request body`);
  } else if (msg.method !== 'initialize' && headerVersion !== null && !SUPPORTED.includes(headerVersion)) {
    return failure(400, id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: headerVersion });
  }

  const ok = (result: Record<string, unknown>): Response =>
    reply(200, {
      jsonrpc: '2.0',
      id,
      result: modern ? { resultType: 'complete', ...result, _meta: { [SERVER_KEY]: server.info } } : result,
    });
  const cacheable = { ttlMs: 3_600_000, cacheScope: 'public' };

  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
        capabilities: { tools: {} },
        serverInfo: server.info,
        instructions: server.instructions,
      });
    case 'server/discover':
      return ok({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: server.instructions, ...cacheable });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: server.tools, ...(modern ? cacheable : {}) });
    case 'tools/call': {
      if (!server.tools.some((t) => t.name === params.name)) return failure(modern ? 400 : 200, id, -32602, `Unknown tool: ${params.name}`);
      const args = params.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args)) return failure(modern ? 400 : 200, id, -32602, 'arguments must be an object');
      return ok(await server.call(params.name, args));
    }
    default:
      return failure(modern ? 404 : 200, id, -32601, `Method not found: ${msg.method}`);
  }
}
