import { NextResponse } from 'next/server';
import { authenticate, bearerKey, MAX_INCIDENT_DAYS, runQuery, type PartnerQuery } from '@/lib/partner-api';
import { getSupabaseAdmin } from '@/lib/supabase-server';

/**
 * The partner picture as an MCP server (Streamable HTTP, JSON responses), so
 * an agency's own assistant can query it the way God's Eye View exposes its
 * picture. The same two queries as the REST API, under the same key, the same
 * tier and the same log (lib/partner-api.ts). Read-only: there is no tool
 * that changes anything.
 */
export const dynamic = 'force-dynamic';

const PROTOCOL = '2025-06-18';

const TOOLS = [
  {
    name: 'get_picture',
    title: 'Statewide picture',
    description:
      'Open incidents per ward in Plateau State with their categories (counts only, last 7 days), and fires seen from space in the last 48 hours. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_incidents',
    title: 'Incidents handed to your agency',
    description: `Incidents handed to the calling agency, newest first, without anything about who reported them. Optional "since": an ISO time within the last ${MAX_INCIDENT_DAYS} days (default 7 days).`,
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO 8601 time' } },
      additionalProperties: false,
    },
  },
] as const;

const QUERY_OF: Record<string, PartnerQuery> = { get_picture: 'picture', list_incidents: 'incidents' };

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const reply = (id: RpcRequest['id'], result: unknown) => NextResponse.json({ jsonrpc: '2.0', id, result });
const failure = (id: RpcRequest['id'] | null, code: number, message: string, status = 200) =>
  NextResponse.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, { status });

export async function POST(request: Request) {
  let msg: RpcRequest;
  try {
    msg = (await request.json()) as RpcRequest;
  } catch {
    return failure(null, -32700, 'Parse error', 400);
  }
  if (Array.isArray(msg) || msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return failure(msg?.id ?? null, -32600, 'Invalid request', 400);
  }
  // A notification (no id) is acknowledged and answered with nothing.
  if (msg.id === undefined) return new NextResponse(null, { status: 202 });

  const admin = getSupabaseAdmin();
  const auth = await authenticate(admin, bearerKey(request), msg.method === 'tools/call' ? String(msg.params?.name ?? 'tools/call') : msg.method);
  if ('outcome' in auth) return failure(msg.id, -32001, auth.outcome, auth.status);

  switch (msg.method) {
    case 'initialize':
      return reply(msg.id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'plateau-eye-partner', title: 'Plateau Eye partner picture', version: '1.0.0' },
        instructions:
          'Read-only picture for a partner agency. What you see is limited by your agency: incidents handed to you, and counts for the rest. Every call is logged for Plateau Eye HQ.',
      });
    case 'ping':
      return reply(msg.id, {});
    case 'tools/list':
      return reply(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const query = QUERY_OF[name];
      if (!query) return failure(msg.id, -32602, `Unknown tool: ${name}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const r = await runQuery(admin, auth.caller, query, args);
      return reply(msg.id, {
        content: [{ type: 'text', text: JSON.stringify(r.body) }],
        structuredContent: r.body,
        isError: r.status !== 200,
      });
    }
    default:
      return failure(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
