// The advisory step after each fire fetch. What must hold: without a
// baseline it raises nothing and says why; it judges only night fires from
// the last nights; it writes one advisory per ward per night without ever
// touching HQ's review; and every run is recorded.
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ADVISORY_FEED, raiseFireAdvisories } from './fire-advisory-run';
import { BASELINE_CELL_DEG, type FireBaseline } from './fire-baseline';
import type { NightFire } from './fire-advisory';

const NOW = Date.parse('2026-12-02T09:00:00Z');

const baseline: FireBaseline = {
  version: 1,
  generated_at: '2026-11-30T00:00:00Z',
  method: { unit: '', cell_deg: BASELINE_CELL_DEG, confidence: ['nominal', 'high'], week: '', sources: [] },
  years: [2019, 2020, 2021, 2022, 2023, 2024, 2025],
  coverage: {},
  totals: { detections: 0, low_confidence: 0, outside_years: 0, outside_plateau: 0, cell_days: 0 },
  wards: {},
  lgas: {},
};

const fire: NightFire = {
  latitude: 9.5,
  longitude: 9.0,
  observed_at: '2026-12-02T00:30:00Z',
  confidence: 'high',
  daynight: 'N',
  geo_lga: 'MANGU',
  geo_ward: 'GINDIRI  II',
};

/** A stand-in for the service-role client: records what each call asked. */
function fake(opts: { fires?: NightFire[]; existing?: object[]; readError?: string; writeError?: string } = {}) {
  const calls: { table: string; op: string; args: unknown[] }[] = [];
  const runs: Record<string, unknown>[] = [];
  const client = {
    from: (table: string) => {
      const q = {
        filters: [] as unknown[],
        select(...args: unknown[]) {
          calls.push({ table, op: 'select', args });
          return q;
        },
        eq(...args: unknown[]) {
          q.filters.push(['eq', ...args]);
          return q;
        },
        gte(...args: unknown[]) {
          q.filters.push(['gte', ...args]);
          return q;
        },
        async limit() {
          calls.push({ table, op: 'filters', args: q.filters });
          return opts.readError
            ? { data: null, error: { message: opts.readError } }
            : { data: opts.fires ?? [], error: null };
        },
        async in() {
          return { data: opts.existing ?? [], error: null };
        },
        async upsert(rows: unknown, options: unknown) {
          calls.push({ table, op: 'upsert', args: [rows, options] });
          return { error: opts.writeError ? { message: opts.writeError } : null };
        },
        async insert(row: Record<string, unknown>) {
          if (table === 'intel_ingest_runs') runs.push(row);
          return { error: null };
        },
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { client, calls, runs };
}

describe('raiseFireAdvisories', () => {
  it('raises nothing without a baseline, and records why', async () => {
    const f = fake({ fires: [fire] });
    const r = await raiseFireAdvisories(f.client, { baseline: null, problem: 'no fire baseline yet' }, NOW);
    expect(r).toEqual({ ok: false, raised: 0, added: 0, problem: 'no fire baseline yet' });
    expect(f.runs).toEqual([{ feed: ADVISORY_FEED, ok: false, seen: 0, added: 0, error: 'no fire baseline yet' }]);
    expect(f.calls).toEqual([]);
  });

  it('reads only night fires from the last 36 hours', async () => {
    const f = fake();
    await raiseFireAdvisories(f.client, { baseline, problem: null }, NOW);
    const read = f.calls.find((c) => c.op === 'filters')!;
    expect(read.table).toBe('fire_detections');
    expect(read.args).toEqual([
      ['eq', 'daynight', 'N'],
      ['gte', 'observed_at', '2026-11-30T21:00:00.000Z'],
    ]);
  });

  it('writes the advisory, keyed per ward per night, and never the review columns', async () => {
    const f = fake({ fires: [fire] });
    const r = await raiseFireAdvisories(f.client, { baseline, problem: null }, NOW);
    expect(r).toEqual({ ok: true, raised: 1, added: 1, problem: null });
    const write = f.calls.find((c) => c.op === 'upsert')!;
    const [rows, options] = write.args as [Record<string, unknown>[], unknown];
    expect(write.table).toBe('intel_advisories');
    expect(options).toEqual({ onConflict: 'kind,geo_lga,geo_ward,night_of' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'UNUSUAL_NIGHT_FIRE', rule: 'RARE', geo_ward: 'GINDIRI  II', night_of: '2026-12-01' });
    for (const col of ['status', 'reviewed_by', 'reviewed_at', 'review_note']) expect(rows[0]).not.toHaveProperty(col);
    expect(f.runs).toEqual([{ feed: ADVISORY_FEED, ok: true, seen: 1, added: 1, error: null }]);
  });

  it('counts an advisory it already raised that night as updated, not new', async () => {
    const f = fake({
      fires: [fire],
      existing: [{ kind: 'UNUSUAL_NIGHT_FIRE', geo_lga: 'MANGU', geo_ward: 'GINDIRI  II', night_of: '2026-12-01' }],
    });
    expect(await raiseFireAdvisories(f.client, { baseline, problem: null }, NOW)).toMatchObject({ raised: 1, added: 0 });
  });

  it('records a quiet night as a good run with nothing raised', async () => {
    const f = fake({ fires: [] });
    expect(await raiseFireAdvisories(f.client, { baseline, problem: null }, NOW)).toEqual({
      ok: true, raised: 0, added: 0, problem: null,
    });
    expect(f.runs).toEqual([{ feed: ADVISORY_FEED, ok: true, seen: 0, added: 0, error: null }]);
  });

  it('records a failed read or write as a failed run', async () => {
    const a = fake({ readError: 'boom' });
    expect((await raiseFireAdvisories(a.client, { baseline, problem: null }, NOW)).problem).toBe('could not read fires: boom');
    const b = fake({ fires: [fire], writeError: 'relation "intel_advisories" does not exist' });
    const r = await raiseFireAdvisories(b.client, { baseline, problem: null }, NOW);
    expect(r.ok).toBe(false);
    expect(b.runs.at(-1)).toMatchObject({ ok: false, error: 'could not write advisories: relation "intel_advisories" does not exist' });
  });

  it('refuses to judge on a read that may have been cut off', async () => {
    const f = fake({ fires: Array.from({ length: 5000 }, () => fire) });
    const r = await raiseFireAdvisories(f.client, { baseline, problem: null }, NOW);
    expect(r.ok).toBe(false);
    expect(r.problem).toContain('partial read');
    expect(f.calls.some((c) => c.op === 'upsert')).toBe(false);
  });
});
