// The Ask-the-map route. What must hold: only HQ; no key, a plain 503 and
// nothing recorded; an empty or overlong question refused; a busy asker
// limited; every answered question recorded with its reads and who asked;
// a failure to reach Claude reported and recorded, not dressed as an answer;
// marking wrong records who, and can be undone.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let role: { ok: true; userId: string; role: string } | { ok: false; status: 401 | 403; error: string };
let apiKey: string;
let recent: number;
let inserted: Record<string, unknown>[];
let updated: Record<string, unknown>[];
let ask: ReturnType<typeof vi.fn>;

vi.mock('@/lib/supabase-server', () => ({
  requireRole: async () => role,
  getSupabaseFromCookies: async () => ({ session: 'asker' }),
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ gte: async () => ({ count: recent, error: null }) }) }),
      insert: (row: Record<string, unknown>) => {
        inserted.push(row);
        return { select: () => ({ single: async () => ({ data: { id: 'q-1', asked_at: row.asked_at }, error: null }) }) };
      },
      update: (row: Record<string, unknown>) => {
        updated.push(row);
        return { eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: { id: 'q-1', ...row }, error: null }) }) }) };
      },
    }),
  }),
}));

// The test environment looks like a browser, where the real SDK refuses to
// start; the route only constructs a client and hands its create() on.
vi.mock('@anthropic-ai/sdk', () => {
  class APIError extends Error {
    status?: number;
  }
  class Anthropic {
    static APIError = APIError;
    static AuthenticationError = class extends APIError {};
    static RateLimitError = class extends APIError {};
    static APIConnectionError = class extends APIError {};
    beta = { messages: { create: async () => ({}) } };
  }
  return { default: Anthropic };
});

vi.mock('@/lib/env', () => ({ serverEnv: () => ({ anthropicApiKey: apiKey }) }));

vi.mock('@/lib/ask-map', async (orig) => {
  const real = await orig<typeof import('@/lib/ask-map')>();
  return { ...real, askTheMap: (...a: unknown[]) => ask(...a) };
});

beforeEach(() => {
  role = { ok: true, userId: 'hq-1', role: 'HQ_COMMAND' };
  apiKey = 'test-key';
  recent = 0;
  inserted = [];
  updated = [];
  ask = vi.fn(async () => ({
    answer: 'One incident. Source: Plateau Eye reports, read 21:00 WAT.',
    sources: [{ tool: 'count_incidents', source: 'Plateau Eye incident reports', params: {}, read_at: 'x', freshness: 'live', rows: 1 }],
    stop: 'end_turn',
    model: 'claude-opus-5-5',
    rounds: 2,
  }));
});

async function post(body: unknown) {
  const { POST } = await import('./route');
  return POST(new Request('http://localhost/api/intel/ask', { method: 'POST', body: JSON.stringify(body) }));
}

async function patch(body: unknown) {
  const { PATCH } = await import('./route');
  return PATCH(new Request('http://localhost/api/intel/ask', { method: 'PATCH', body: JSON.stringify(body) }));
}

describe('POST /api/intel/ask', () => {
  it('refuses anyone who is not HQ', async () => {
    role = { ok: false, status: 403, error: 'Forbidden' };
    expect((await post({ question: 'x' })).status).toBe(403);
    expect(ask).not.toHaveBeenCalled();
  });

  it('says plainly when no key is set, and records nothing', async () => {
    apiKey = '';
    const res = await post({ question: 'Fires tonight?' });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/ANTHROPIC_API_KEY/);
    expect(inserted).toEqual([]);
  });

  it('refuses an empty or overlong question', async () => {
    expect((await post({ question: '   ' })).status).toBe(400);
    expect((await post({ question: 'x'.repeat(501) })).status).toBe(400);
  });

  it('limits a busy asker', async () => {
    recent = 30;
    expect((await post({ question: 'Fires tonight?' })).status).toBe(429);
    expect(ask).not.toHaveBeenCalled();
  });

  it('answers with the asker\'s own session and records the question, answer, reads and asker', async () => {
    const res = await post({ question: ' Reports in Riyom? ', history: [{ question: 'a', answer: 'b' }, { junk: 1 }] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id: 'q-1', answer: expect.stringMatching(/^One incident/), stop: 'end_turn' });
    expect(body.sources).toHaveLength(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      db: { session: 'asker' },
      question: 'Reports in Riyom?',
      history: [{ question: 'a', answer: 'b' }],
    }));
    expect(inserted[0]).toMatchObject({ asked_by: 'hq-1', question: 'Reports in Riyom?', stop: 'end_turn', model: 'claude-opus-5-5', rounds: 2, error: null });
    expect(inserted[0].sources).toHaveLength(1);
  });

  it('reports and records a failure to reach Claude, never an empty answer as if it were one', async () => {
    ask = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    const res = await post({ question: 'Fires tonight?' });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/socket hang up/);
    expect(inserted[0]).toMatchObject({ stop: 'error', answer: '', error: expect.stringMatching(/socket hang up/) });
  });
});

describe('PATCH /api/intel/ask', () => {
  it('marks an answer wrong with who and when, and can clear it', async () => {
    expect((await patch({ id: 'q-1', wrong: true, note: 'Riyom had 3, not 1' })).status).toBe(200);
    expect(updated[0]).toMatchObject({ marked_wrong_by: 'hq-1', wrong_note: 'Riyom had 3, not 1', marked_wrong_at: expect.any(String) });
    expect((await patch({ id: 'q-1', wrong: false })).status).toBe(200);
    expect(updated[1]).toEqual({ marked_wrong_at: null, marked_wrong_by: null, wrong_note: null });
  });

  it('refuses a malformed mark and anyone not HQ', async () => {
    expect((await patch({ id: 'q-1', wrong: 'yes' })).status).toBe(400);
    expect((await patch({ wrong: true })).status).toBe(400);
    role = { ok: false, status: 401, error: 'Authentication required' };
    expect((await patch({ id: 'q-1', wrong: true })).status).toBe(401);
  });
});
