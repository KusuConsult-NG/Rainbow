// Burn-scar evidence on request. What must hold: only HQ; an incident without
// a GPS fix is refused, not guessed at; without credentials it says so; a
// result is recorded with its pictures in the private bucket and handed back
// with short-lived links; a failure is recorded as a failure with the secret
// removed; and a second press within minutes does not ask Copernicus again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BurnEvidence } from '@/lib/burn-scar-run';

const SECRET = 'cdse-secret-xyz';
let role: { ok: true; userId: string; role: string } | { ok: false; status: 401 | 403; error: string };
let alertRow: Record<string, unknown> | null;
let recent: Record<string, unknown>[];
let inserted: Record<string, unknown>[];
let uploads: string[];
let built: BurnEvidence | Error;
let buildCalls: unknown[];

vi.mock('@/lib/supabase-server', () => ({
  requireRole: async () => role,
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      const chain = () => q;
      Object.assign(q, {
        select: chain,
        eq: chain,
        neq: chain,
        gte: chain,
        order: chain,
        limit: async () => ({ data: table === 'burn_scar_evidence' ? recent : [], error: null }),
        maybeSingle: async () => ({ data: alertRow, error: null }),
        insert: (row: Record<string, unknown>) => {
          inserted.push(row);
          const done = { data: { ...row }, error: null };
          return Object.assign(Promise.resolve({ error: null }), {
            select: () => ({ single: async () => done }),
          });
        },
      });
      return q;
    },
    storage: {
      from: () => ({
        upload: async (path: string) => {
          uploads.push(path);
          return { error: null };
        },
        createSignedUrls: async (paths: string[]) => ({
          data: paths.map((p) => ({ path: p, signedUrl: `https://signed.test/${p}?token=t` })),
        }),
      }),
    },
  }),
}));

vi.mock('@/lib/burn-scar-run', () => ({
  buildBurnEvidence: async (...args: unknown[]) => {
    buildCalls.push(args);
    if (built instanceof Error) throw built;
    return built;
  },
}));

const PNG = new Uint8Array([137, 80, 78, 71]);
const DONE: BurnEvidence = {
  status: 'DONE',
  bbox: [8.98, 9.48, 9.02, 9.52],
  before: { id: 'S2A_before', datetime: '2026-03-05T10:00:00Z', cloud: 3 },
  after: { id: 'S2B_after', datetime: '2026-03-20T10:00:00Z', cloud: 4 },
  area: {
    byClass: { UNBURNED: 600, LOW: 4, MODERATE_LOW: 2, MODERATE_HIGH: 1, HIGH: 1 },
    burnedHa: 8,
    clearShare: 0.9,
  },
  summary: 'About 8 ha burned between 5 Mar 2026 and 20 Mar 2026',
  images: { before: PNG, after: PNG, dnbr: PNG },
};

beforeEach(() => {
  role = { ok: true, userId: 'hq-1', role: 'HQ_COMMAND' };
  alertRow = { id: 'a-1', latitude: 9.5, longitude: 9.0, created_at: '2026-03-10T14:00:00Z' };
  recent = [];
  inserted = [];
  uploads = [];
  built = DONE;
  buildCalls = [];
  vi.stubEnv('CDSE_CLIENT_ID', 'client-1');
  vi.stubEnv('CDSE_CLIENT_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());

async function post(body: unknown = { alert_id: 'a-1' }) {
  const { POST } = await import('./route');
  return POST(new Request('http://localhost/api/intel/burn-scar', { method: 'POST', body: JSON.stringify(body) }));
}

describe('who may ask', () => {
  it('refuses anyone who is not HQ', async () => {
    role = { ok: false, status: 403, error: 'Insufficient privileges' };
    expect((await post()).status).toBe(403);
    expect(buildCalls).toEqual([]);
  });
});

describe('a request', () => {
  it('records the evidence, keeps the pictures in the private bucket and returns short-lived links', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const { evidence } = await res.json();
    expect(uploads).toHaveLength(3);
    expect(uploads.every((p) => p.startsWith('a-1/') && p.endsWith('.png'))).toBe(true);
    expect(inserted[0]).toMatchObject({
      alert_id: 'a-1',
      requested_by: 'hq-1',
      status: 'DONE',
      before_at: '2026-03-05T10:00:00Z',
      after_at: '2026-03-20T10:00:00Z',
      burned_ha: 8,
      clear_share: 0.9,
    });
    expect(evidence.images.before).toMatch(/^https:\/\/signed\.test\/a-1\/.+\/before\.png\?token=/);
    // It looked at the incident's own place and time.
    expect(buildCalls[0]).toEqual([expect.anything(), { latitude: 9.5, longitude: 9.0, incidentAt: '2026-03-10T14:00:00Z' }]);
  });

  it('records "no clear image yet" without pictures', async () => {
    built = { ...DONE, status: 'NO_CLEAR_IMAGE', after: null, area: null, images: null, summary: 'No evidence yet: try again later.' };
    expect((await post()).status).toBe(200);
    expect(uploads).toEqual([]);
    expect(inserted[0]).toMatchObject({ status: 'NO_CLEAR_IMAGE', burned_ha: null, before_image: null });
  });

  it('refuses an incident with no GPS fix, rather than guessing a place', async () => {
    alertRow = { id: 'a-1', latitude: null, longitude: null, created_at: '2026-03-10T14:00:00Z' };
    const res = await post();
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain('no GPS position');
    expect(buildCalls).toEqual([]);
  });

  it('says it is not configured, rather than "no images", without credentials', async () => {
    vi.stubEnv('CDSE_CLIENT_SECRET', '');
    expect((await post()).status).toBe(503);
  });

  it('answers a second press within minutes from the last result, without asking Copernicus again', async () => {
    recent = [{ id: 'e-0', status: 'DONE', before_image: 'a-1/e-0/before.png', after_image: null, dnbr_image: null }];
    const res = await post();
    const body = await res.json();
    expect(body.repeated).toBe(true);
    expect(body.evidence.id).toBe('e-0');
    expect(buildCalls).toEqual([]);
  });

  it('records a failure as a failure, with the secret removed', async () => {
    built = new Error(`token request with ${SECRET} was refused`);
    const res = await post();
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain(SECRET);
    expect(inserted[0]).toMatchObject({ status: 'FAILED' });
    expect(String(inserted[0].error)).toContain('[CDSE_SECRET]');
  });

  it('needs an incident to look at', async () => {
    expect((await post({})).status).toBe(400);
    alertRow = null;
    expect((await post()).status).toBe(404);
  });
});
