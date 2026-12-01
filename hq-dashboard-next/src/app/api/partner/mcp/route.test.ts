// The partner picture over MCP. What must hold: the handshake and the tool
// list answer; a tool call runs the same query, under the same key; a bad key
// is refused before anything is answered; a notification gets no body.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let caller: { caller: { keyId: string; agency: string } } | { outcome: string; status: number };
let queries: unknown[];

vi.mock('@/lib/supabase-server', () => ({ getSupabaseAdmin: () => ({}) }));
vi.mock('@/lib/partner-api', () => ({
  MAX_INCIDENT_DAYS: 30,
  bearerKey: (r: Request) => r.headers.get('authorization')?.replace('Bearer ', '') ?? null,
  authenticate: async () => caller,
  runQuery: async (_a: unknown, c: unknown, q: string, args: unknown) => {
    queries.push({ c, q, args });
    return { status: 200, body: { agency: 'POLICE', query: q } };
  },
}));

beforeEach(() => {
  caller = { caller: { keyId: 'k-1', agency: 'POLICE' } };
  queries = [];
});

async function rpc(body: unknown, key = 'rbw_police_x') {
  const { POST } = await import('./route');
  return POST(
    new Request('http://localhost/api/partner/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('the partner MCP endpoint', () => {
  it('answers the handshake with its tools capability', async () => {
    const r = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
    expect(r.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(r.result.serverInfo.name).toBe('plateau-eye-partner');
  });

  it('lists exactly the two read-only tools', async () => {
    const r = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(r.result.tools.map((t: { name: string }) => t.name)).toEqual(['get_picture', 'list_incidents']);
  });

  it('runs a tool call as the same query, for the caller, with its arguments', async () => {
    const r = await (
      await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_incidents', arguments: { since: '2026-11-30T00:00:00Z' } } })
    ).json();
    expect(queries).toEqual([{ c: { keyId: 'k-1', agency: 'POLICE' }, q: 'incidents', args: { since: '2026-11-30T00:00:00Z' } }]);
    expect(r.result.structuredContent).toEqual({ agency: 'POLICE', query: 'incidents' });
    expect(JSON.parse(r.result.content[0].text)).toEqual({ agency: 'POLICE', query: 'incidents' });
    expect(r.result.isError).toBe(false);
  });

  it('refuses a bad key before answering anything', async () => {
    caller = { outcome: 'BAD_KEY', status: 401 };
    const res = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(res.status).toBe(401);
    expect((await res.json()).error.message).toBe('BAD_KEY');
  });

  it('says an unknown tool is unknown, and runs nothing', async () => {
    const r = await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete_everything' } })).json();
    expect(r.error.code).toBe(-32602);
    expect(queries).toEqual([]);
  });

  it('acknowledges a notification with no body', async () => {
    const res = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(res.status).toBe(202);
  });
});
