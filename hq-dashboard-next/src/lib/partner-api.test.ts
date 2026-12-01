// The partner-agency API. What must hold: a key is stored only as its hash;
// a missing, unknown or revoked key is refused and the refusal logged; a key
// that calls too often is refused; an accepted query asks the tier functions
// for the CALLER's agency only; and every call is a row HQ can read.
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { authenticate, bearerKey, hashKey, newKey, RATE_PER_MINUTE, runQuery } from './partner-api';

const NOW = Date.parse('2026-12-01T12:00:00Z');

interface FakeOpts {
  key?: { id: string; agency: string; revoked_at: string | null } | null;
  recentCalls?: number;
  rpcRows?: Record<string, unknown[]>;
}

/** A stand-in for the service-role client that records what was asked. */
function fake(opts: FakeOpts = {}) {
  const logged: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const lookups: unknown[][] = [];
  const client = {
    from(table: string) {
      const q: Record<string, unknown> = {};
      const self = () => q;
      Object.assign(q, {
        select: (_cols: string, o?: { head?: boolean }) => {
          if (o?.head) {
            return { eq: () => ({ gte: async () => ({ count: opts.recentCalls ?? 0, error: null }) }) };
          }
          return q;
        },
        eq: (...args: unknown[]) => {
          lookups.push([table, ...args]);
          return q;
        },
        in: self,
        gte: self,
        limit: async () => ({ data: [{ latitude: 9.5 }], error: null }),
        maybeSingle: async () => ({ data: opts.key ?? null, error: null }),
        insert: async (row: Record<string, unknown>) => {
          if (table === 'partner_api_queries') logged.push(row);
          return { error: null };
        },
        update: (row: Record<string, unknown>) => {
          updates.push({ on: table, ...row });
          return { eq: async () => ({ error: null }) };
        },
      });
      return q;
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      return { data: opts.rpcRows?.[fn] ?? [], error: null };
    },
  } as unknown as SupabaseClient;
  return { client, logged, updates, rpcs, lookups };
}

const POLICE_KEY = { id: 'k-1', agency: 'POLICE', revoked_at: null };

describe('keys', () => {
  it('makes a key for an agency and keeps only its hash', () => {
    const k = newKey('POLICE');
    expect(k.key).toMatch(/^rbw_police_[A-Za-z0-9_-]{32}$/);
    expect(k.hash).toBe(hashKey(k.key));
    expect(k.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(k.prefix).toBe(k.key.slice(0, 12));
    expect(newKey('POLICE').key).not.toBe(k.key);
  });

  it('reads the key from a Bearer header only', () => {
    expect(bearerKey(new Request('http://x', { headers: { authorization: 'Bearer rbw_police_abc' } }))).toBe('rbw_police_abc');
    expect(bearerKey(new Request('http://x', { headers: { authorization: 'Basic abc' } }))).toBeNull();
    expect(bearerKey(new Request('http://x'))).toBeNull();
  });
});

describe('authenticate', () => {
  it('refuses a missing key, and logs it', async () => {
    const f = fake();
    expect(await authenticate(f.client, null, 'picture', NOW)).toEqual({ outcome: 'BAD_KEY', status: 401 });
    expect(f.logged).toEqual([expect.objectContaining({ outcome: 'BAD_KEY', query: 'picture', key_id: null })]);
  });

  it('looks a key up by its hash, never by the key itself', async () => {
    const f = fake({ key: POLICE_KEY });
    await authenticate(f.client, 'rbw_police_secret', 'picture', NOW);
    expect(f.lookups).toContainEqual(['partner_api_keys', 'key_hash', hashKey('rbw_police_secret')]);
    expect(JSON.stringify(f.lookups)).not.toContain('rbw_police_secret');
  });

  it('refuses an unknown key and a revoked one, and logs each', async () => {
    const unknown = fake({ key: null });
    expect(await authenticate(unknown.client, 'rbw_nope', 'picture', NOW)).toEqual({ outcome: 'BAD_KEY', status: 401 });
    const revoked = fake({ key: { ...POLICE_KEY, revoked_at: '2026-11-30T00:00:00Z' } });
    expect(await authenticate(revoked.client, 'rbw_old', 'incidents', NOW)).toEqual({ outcome: 'REVOKED', status: 401 });
    expect(revoked.logged[0]).toMatchObject({ outcome: 'REVOKED', key_id: 'k-1', agency: 'POLICE' });
  });

  it(`refuses a key that has called ${RATE_PER_MINUTE} times in the last minute`, async () => {
    const f = fake({ key: POLICE_KEY, recentCalls: RATE_PER_MINUTE });
    expect(await authenticate(f.client, 'rbw_busy', 'picture', NOW)).toEqual({ outcome: 'RATE_LIMITED', status: 429 });
    expect(f.logged[0]).toMatchObject({ outcome: 'RATE_LIMITED' });
  });

  it('accepts a good key and records when it was used', async () => {
    const f = fake({ key: POLICE_KEY });
    expect(await authenticate(f.client, 'rbw_good', 'picture', NOW)).toEqual({ caller: { keyId: 'k-1', agency: 'POLICE' } });
    expect(f.updates).toEqual([{ on: 'partner_api_keys', last_used_at: new Date(NOW).toISOString() }]);
  });
});

describe('runQuery', () => {
  const caller = { keyId: 'k-1', agency: 'POLICE' as const };

  it('asks for the incidents handed to the CALLER\'s agency, 7 days back by default, and logs the count', async () => {
    const f = fake({ rpcRows: { partner_incidents: [{ id: 'a-1' }, { id: 'a-2' }] } });
    const r = await runQuery(f.client, caller, 'incidents', {}, NOW);
    expect(r.status).toBe(200);
    expect(f.rpcs).toEqual([{ fn: 'partner_incidents', args: { p_agency: 'POLICE', p_since: '2026-11-24T12:00:00.000Z' } }]);
    expect(r.body.incidents).toHaveLength(2);
    expect(f.logged).toEqual([expect.objectContaining({ query: 'incidents', outcome: 'OK', rows_out: 2, agency: 'POLICE' })]);
  });

  it('refuses a "since" beyond 30 days or in the future, and logs the refusal', async () => {
    for (const since of ['2026-10-01T00:00:00Z', '2026-12-05T00:00:00Z', 'last week']) {
      const f = fake();
      const r = await runQuery(f.client, caller, 'incidents', { since }, NOW);
      expect(r.status).toBe(400);
      expect(f.rpcs).toEqual([]);
      expect(f.logged[0]).toMatchObject({ outcome: 'BAD_REQUEST' });
    }
  });

  it('gives the picture as ward counts and fires, and nothing per incident', async () => {
    const f = fake({ rpcRows: { partner_ward_picture: [{ geo_ward: 'GINDIRI  II', open_incidents: 2 }] } });
    const r = await runQuery(f.client, caller, 'picture', {}, NOW);
    expect(r.status).toBe(200);
    expect(f.rpcs).toEqual([{ fn: 'partner_ward_picture', args: { p_since: '2026-11-24T12:00:00.000Z' } }]);
    expect(r.body).toMatchObject({ agency: 'POLICE', wards: { rows: [{ open_incidents: 2 }] }, fires: { available: true } });
    expect(f.logged[0]).toMatchObject({ query: 'picture', outcome: 'OK', rows_out: 2 });
  });
});
