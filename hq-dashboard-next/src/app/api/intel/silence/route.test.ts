// The quiet-ward check. What must hold: only the scheduler runs it; with no
// counts at all it says so rather than calling every ward quiet; it raises an
// advisory per quiet ward without touching HQ's review; every run is recorded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { geoKey } from '@/lib/geo-key';
import { wardCentroids } from '@/lib/ward_centroids';
import { distanceKm } from '@/lib/fire-corroboration';
import { NEIGHBOUR_KM, USUAL_WINDOWS, WINDOW_MS, windowOf } from '@/lib/ward-silence';

const SECRET = 'a-long-shared-intel-secret';
let rows: Record<string, unknown>[];
let runs: Record<string, unknown>[];
let upserts: { rows: Record<string, unknown>[]; options: unknown }[];

vi.mock('@/lib/supabase-server', () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({ gte: () => ({ limit: async () => ({ data: rows, error: null }) }) }),
      insert: async (row: Record<string, unknown>) => {
        if (table === 'intel_ingest_runs') runs.push(row);
        return { error: null };
      },
      upsert: async (r: Record<string, unknown>[], options: unknown) => {
        upserts.push({ rows: r, options });
        return { error: null };
      },
    }),
  }),
}));

beforeEach(() => {
  rows = [];
  runs = [];
  upserts = [];
  vi.stubEnv('INTEL_INGEST_SECRET', SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function run(headers: Record<string, string> = { 'x-intel-secret': SECRET }) {
  const { POST } = await import('./route');
  return POST(new Request('http://localhost/api/intel/silence', { method: 'POST', headers }));
}

describe('the quiet-ward check', () => {
  it('refuses without the secret, and refuses to run open', async () => {
    expect((await run({})).status).toBe(401);
    vi.stubEnv('INTEL_INGEST_SECRET', '');
    expect((await run()).status).toBe(503);
    expect(runs).toEqual([]);
  });

  it('with no counts at all, records that, rather than calling every ward quiet', async () => {
    const res = await run();
    expect((await res.json()).problem).toContain('no check-ins');
    expect(runs).toEqual([expect.objectContaining({ feed: 'WARD_CHECK_INS', ok: false })]);
    expect(upserts).toEqual([]);
  });

  it('raises an advisory for a ward gone quiet, keyed per ward per day, never touching the review', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.parse('2026-12-02T01:20:00Z');
    vi.setSystemTime(now);
    const latest = windowOf(now) - WINDOW_MS;
    const target = wardCentroids.find(
      (w) => wardCentroids.filter((o) => o !== w && distanceKm(w.lat, w.lng, o.lat, o.lng) <= NEIGHBOUR_KM).length >= 2,
    )!;
    const near = wardCentroids.filter((o) => o !== target && distanceKm(target.lat, target.lng, o.lat, o.lng) <= NEIGHBOUR_KM).slice(0, 2);
    const add = (w: typeof target, usual: number, current: number) => {
      for (let i = 1; i <= USUAL_WINDOWS; i += 1) {
        rows.push({ bucket: new Date(latest - i * WINDOW_MS).toISOString(), lga_key: geoKey(w.lga), ward_key: geoKey(w.ward), geo_lga: w.lga, geo_ward: w.ward, phones: usual });
      }
      if (current) rows.push({ bucket: new Date(latest).toISOString(), lga_key: geoKey(w.lga), ward_key: geoKey(w.ward), geo_lga: w.lga, geo_ward: w.ward, phones: current });
    };
    add(target, 30, 2);
    near.forEach((w) => add(w, 20, 20));

    const body = await (await run()).json();
    expect(body).toMatchObject({ ok: true, raised: 1, wards: 3 });
    expect(upserts[0].options).toEqual({ onConflict: 'kind,geo_lga,geo_ward,night_of' });
    expect(upserts[0].rows[0]).toMatchObject({ kind: 'WARD_SILENCE', geo_ward: target.ward });
    for (const col of ['status', 'reviewed_by', 'reviewed_at', 'review_note']) expect(upserts[0].rows[0]).not.toHaveProperty(col);
    expect(runs).toEqual([{ feed: 'WARD_CHECK_INS', ok: true, seen: 3, added: 1, error: null }]);
  });
});
