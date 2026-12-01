// The 3D view's route. What must hold: only HQ; an incident without a GPS
// fix has no ground to draw; a complete ground kept less than a day is served
// from the bucket; a fresh one is built and kept only when complete; fires
// are read fresh every time, inside the square, around the incident.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let role: { ok: true; userId: string; role: string } | { ok: false; status: 401 | 403; error: string };
let alert: Record<string, unknown> | null;
let kept: string | null;
let uploads: { path: string }[];
let fireFilters: [string, string, unknown][];
let build: ReturnType<typeof vi.fn>;

vi.mock('@/lib/supabase-server', () => ({
  requireRole: async () => role,
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'alerts') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: alert, error: null }) }) }) };
      }
      // fire_detections: record every filter, answer one fire.
      const q: Record<string, unknown> = {};
      for (const m of ['gte', 'lte', 'neq']) {
        q[m] = (col: string, v: unknown) => {
          fireFilters.push([m, col, v]);
          return q;
        };
      }
      q.select = () => q;
      q.order = () => q;
      q.limit = async () => ({ data: [{ id: 'f1', latitude: 9.51, longitude: 9.01, observed_at: '2026-12-01T19:00:00Z', confidence: 'high', daynight: 'N' }], error: null });
      return q;
    },
    storage: {
      from: () => ({
        download: async () => ({ data: kept === null ? null : { text: async () => kept } }),
        upload: async (path: string) => {
          uploads.push({ path });
          return { error: null };
        },
      }),
    },
  }),
}));

vi.mock('@/lib/scene-3d', async (orig) => {
  const real = await orig<typeof import('@/lib/scene-3d')>();
  return { ...real, buildGroundScene: (...a: unknown[]) => build(...a) };
});

const COMPLETE = {
  bbox: [8.97, 9.47, 9.03, 9.53],
  terrain: { width: 2, height: 2, metres: [1, 2, 3, 4] },
  image: { png: new Uint8Array([1, 2, 3]), scene: { id: 'S2', datetime: '2026-11-28T10:00:00Z', cloud: 5 } },
  osm: { roads: [], buildings: [], truncated: false },
  notes: [],
};

beforeEach(() => {
  role = { ok: true, userId: 'hq-1', role: 'HQ_COMMAND' };
  alert = { id: 'a-1', latitude: 9.5, longitude: 9.0, created_at: '2026-12-01T18:00:00Z' };
  kept = null;
  uploads = [];
  fireFilters = [];
  build = vi.fn(async () => COMPLETE);
});

async function get(id = 'a-1') {
  const { GET } = await import('./route');
  return GET(new Request(`http://localhost/api/intel/scene?alert_id=${id}`));
}

describe('GET /api/intel/scene', () => {
  it('refuses anyone who is not HQ', async () => {
    role = { ok: false, status: 403, error: 'Forbidden' };
    expect((await get()).status).toBe(403);
    expect(build).not.toHaveBeenCalled();
  });

  it('has no ground to draw for an incident without a GPS fix', async () => {
    alert = { id: 'a-1', latitude: null, longitude: null, created_at: '2026-12-01T18:00:00Z' };
    expect((await get()).status).toBe(422);
    alert = { id: 'a-1', latitude: 0, longitude: 0, created_at: '2026-12-01T18:00:00Z' };
    expect((await get()).status).toBe(422);
  });

  it('builds the ground, sends the image as a data URL, keeps it, and reads fires in the square', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.image.dataUrl).toBe('data:image/png;base64,AQID');
    expect(body.image.scene.datetime).toBe('2026-11-28T10:00:00Z');
    expect(body.cached).toBe(false);
    expect(body.fires).toHaveLength(1);
    expect(uploads).toEqual([{ path: 'scene/a-1.json' }]);
    expect(fireFilters).toEqual(expect.arrayContaining([
      ['gte', 'latitude', 9.47],
      ['lte', 'latitude', 9.53],
      ['gte', 'longitude', 8.97],
      ['lte', 'longitude', 9.03],
      ['gte', 'observed_at', '2026-12-01T06:00:00.000Z'],
      ['neq', 'confidence', 'low'],
    ]));
  });

  it('keeps nothing when a part is missing, so it is tried again', async () => {
    build = vi.fn(async () => ({ ...COMPLETE, terrain: null, notes: ['Terrain could not be fetched.'] }));
    const body = await (await get()).json();
    expect(body.notes).toEqual(['Terrain could not be fetched.']);
    expect(uploads).toEqual([]);
  });

  it('serves a ground kept less than a day, without asking Copernicus again', async () => {
    kept = JSON.stringify({ bbox: COMPLETE.bbox, terrain: COMPLETE.terrain, image: null, osm: null, notes: [], built_at: new Date(Date.now() - 3_600_000).toISOString() });
    const body = await (await get()).json();
    expect(body.cached).toBe(true);
    expect(build).not.toHaveBeenCalled();
    expect(body.fires).toHaveLength(1);
  });

  it('rebuilds a ground kept more than a day', async () => {
    kept = JSON.stringify({ ...COMPLETE, image: null, built_at: new Date(Date.now() - 25 * 3_600_000).toISOString() });
    await get();
    expect(build).toHaveBeenCalledTimes(1);
  });
});
