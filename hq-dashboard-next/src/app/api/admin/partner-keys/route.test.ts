// HQ's partner keys. What must hold: only HQ; a new key is returned once and
// only its hash is stored; an unknown agency or an unnamed key is refused;
// revoking stamps who and when.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hashKey } from '@/lib/partner-api';

let role: { ok: true; userId: string; role: string } | { ok: false; status: 401 | 403; error: string };
let inserted: Record<string, unknown>[];
let updated: Record<string, unknown>[];

vi.mock('@/lib/supabase-server', () => ({
  requireRole: async () => role,
  getSupabaseAdmin: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserted.push(row);
        return { select: () => ({ single: async () => ({ data: { id: 'k-1', agency: row.agency, label: row.label, key_prefix: row.key_prefix }, error: null }) }) };
      },
      update: (row: Record<string, unknown>) => {
        updated.push(row);
        return { eq: () => ({ is: async () => ({ error: null }) }) };
      },
      select: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }),
    }),
  }),
}));

beforeEach(() => {
  role = { ok: true, userId: 'hq-1', role: 'HQ_COMMAND' };
  inserted = [];
  updated = [];
});

async function post(body: unknown) {
  const { POST } = await import('./route');
  return POST(new Request('http://localhost/api/admin/partner-keys', { method: 'POST', body: JSON.stringify(body) }));
}

describe('partner keys', () => {
  it('refuses anyone who is not HQ', async () => {
    role = { ok: false, status: 403, error: 'Insufficient privileges' };
    expect((await post({ agency: 'POLICE', label: 'CP office' })).status).toBe(403);
    expect(inserted).toEqual([]);
  });

  it('returns a new key once, and stores only its hash', async () => {
    const res = await post({ agency: 'POLICE', label: 'CP office system' });
    const body = await res.json();
    expect(body.key).toMatch(/^rbw_police_/);
    expect(inserted[0]).toMatchObject({ agency: 'POLICE', label: 'CP office system', key_hash: hashKey(body.key), created_by: 'hq-1' });
    expect(JSON.stringify(inserted[0])).not.toContain(body.key);
  });

  it('refuses an agency that is not a partner, and a key with no name', async () => {
    expect((await post({ agency: 'AMOTEKUN', label: 'x' })).status).toBe(400);
    expect((await post({ agency: 'ARMY', label: '  ' })).status).toBe(400);
    expect(inserted).toEqual([]);
  });

  it('revokes with who and when', async () => {
    const { DELETE } = await import('./route');
    const res = await DELETE(new Request('http://localhost/api/admin/partner-keys?id=k-1', { method: 'DELETE' }));
    expect(res.status).toBe(200);
    expect(updated[0]).toMatchObject({ revoked_by: 'hq-1' });
    expect(typeof updated[0].revoked_at).toBe('string');
  });
});
