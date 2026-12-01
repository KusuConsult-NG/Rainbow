// The database reads behind Ask the map. What must hold: incidents are folded
// and scored exactly as on the board; nothing about who reported, what they
// wrote or where their phone was reaches the model; a place or window the
// tool cannot honour is refused before any read; a failed read is reported,
// never turned into zero; every read says how fresh its feed is.
import { describe, expect, it } from 'vitest';

import { makeSupabaseStub } from '@/test/supabase-stub';
import { runAskMapTool } from './ask-map-tools';

const NOW = Date.parse('2026-12-01T20:00:00Z'); // 21:00 WAT
const iso = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString();

function report(id: string, over: Record<string, unknown>) {
  return {
    id,
    type: 'Community Attack - Gunmen',
    status: 'PENDING',
    severity: 'HIGH',
    created_at: iso(60),
    geo_lga: 'RIYOM',
    geo_ward: 'RIYOM',
    geo_pu: 'PU 1',
    latitude: 9.63,
    longitude: 8.77,
    reported_by: `user-${id}`,
    description: 'Musa Danjuma says gunmen at his house, call 08031234567',
    arrived_via: 'APP',
    reporter_msisdn: null,
    ussd_confirmed_at: null,
    ...over,
  };
}

function db() {
  const s = makeSupabaseStub();
  s.setRows('alerts', [
    // One event, two people: one incident, CORROBORATED.
    report('a1', { created_at: iso(50) }),
    report('a2', { created_at: iso(40) }),
    // Same person pressing twice: one source, UNCONFIRMED.
    report('b1', { geo_pu: 'PU 9', type: 'Kidnap - Abduction', created_at: iso(30), reported_by: 'user-x' }),
    report('b2', { geo_pu: 'PU 9', type: 'Kidnap - Abduction', created_at: iso(25), reported_by: 'user-x' }),
    // Elsewhere.
    report('c1', { geo_lga: 'BOKKOS', geo_ward: 'BOKKOS', created_at: iso(20) }),
  ]);
  s.setRows('fire_detections', []);
  s.setRows('intel_ingest_runs', [
    { feed: 'FIRMS', ran_at: iso(25), ok: true, error: null },
  ]);
  return s;
}

describe('count_incidents', () => {
  it('folds and scores reports as the board does, for the place asked', async () => {
    const s = db();
    const out = await runAskMapTool(s.client, 'count_incidents', { lga: 'Riyom', since: iso(180) }, NOW);
    expect(out.isError).toBe(false);
    expect(out.result).toMatchObject({
      incidents: 2,
      reports_behind_them: 4,
      by_corroboration: { CORROBORATED: 1, UNCONFIRMED: 1 },
      place: 'Riyom',
    });
  });

  it('filters by corroboration level, category and openness', async () => {
    const s = db();
    const unconfirmed = await runAskMapTool(s.client, 'count_incidents', { lga: 'RIYOM', since: iso(180), level: 'UNCONFIRMED' }, NOW);
    expect(unconfirmed.result.incidents).toBe(1);
    expect((unconfirmed.result.listed as { category: string }[])[0].category.toUpperCase()).toBe('KIDNAP');
    const statewide = await runAskMapTool(s.client, 'count_incidents', { since: iso(180), category: 'community attack' }, NOW);
    expect(statewide.result.incidents).toBe(2);
    expect(statewide.result.by_lga).toEqual({ RIYOM: 1, BOKKOS: 1 });
  });

  it('sends nothing about who reported, what they wrote or where their phone was', async () => {
    const s = db();
    const out = await runAskMapTool(s.client, 'count_incidents', { since: iso(180) }, NOW);
    const text = JSON.stringify(out.result);
    for (const leak of ['Musa', '0803', 'user-', 'reported_by', 'description', 'msisdn', '9.63', '8.77', 'latitude']) {
      expect(text).not.toContain(leak);
    }
  });

  it('says how fresh the read is, and records the read for the console', async () => {
    const s = db();
    const out = await runAskMapTool(s.client, 'count_incidents', { lga: 'RIYOM', since: iso(180) }, NOW);
    expect(out.result.freshness).toMatch(/read live at 1 Dec, 21:00 WAT; newest report in this window 1 Dec, 20:35 WAT/);
    expect(out.note).toMatchObject({ tool: 'count_incidents', rows: 4, params: { lga: 'RIYOM', ward: null } });
  });

  it('refuses an unknown place, a ward without its LGA, and a window too far back, before reading', async () => {
    const s = db();
    const cases = [
      { lga: 'Lagos', since: iso(60) },
      { ward: 'RIYOM', since: iso(60) },
      { lga: 'RIYOM', ward: 'GINDIRI  II', since: iso(60) },
      { since: iso(32 * 24 * 60) },
      { since: 'six pm' },
      {},
    ];
    for (const input of cases) {
      const out = await runAskMapTool(s.client, 'count_incidents', input, NOW);
      expect(out.isError).toBe(true);
    }
    expect(s.selectCount('alerts')).toBe(0);
  });

  it('reports a failed read as a failure, never as zero', async () => {
    const s = db();
    s.setError('alerts', { message: 'permission denied for table alerts' });
    const out = await runAskMapTool(s.client, 'count_incidents', { since: iso(60) }, NOW);
    expect(out.isError).toBe(true);
    expect(out.result.error).toMatch(/could not be read.*do not estimate/);
    expect(out.result).not.toHaveProperty('incidents');
    expect(out.note?.error).toBe('permission denied for table alerts');
  });
});

describe('fires_from_space', () => {
  it('counts nominal and high detections by night and day, and says when FIRMS last ran', async () => {
    const s = db();
    s.setRows('fire_detections', [
      { id: 'f1', latitude: 9.21234, longitude: 9.01, observed_at: iso(200), confidence: 'high', daynight: 'N', frp_mw: 3, satellite: 'N', geo_lga: 'BOKKOS', geo_ward: 'TOFF' },
      { id: 'f2', latitude: 9.2, longitude: 9.0, observed_at: iso(210), confidence: 'nominal', daynight: 'D', frp_mw: 2, satellite: 'N', geo_lga: 'BOKKOS', geo_ward: 'TOFF' },
      { id: 'f3', latitude: 9.2, longitude: 9.0, observed_at: iso(220), confidence: 'low', daynight: 'N', frp_mw: 1, satellite: 'N', geo_lga: 'BOKKOS', geo_ward: 'TOFF' },
      { id: 'f4', latitude: 9.6, longitude: 8.7, observed_at: iso(230), confidence: 'high', daynight: 'N', frp_mw: 1, satellite: 'N', geo_lga: 'RIYOM', geo_ward: 'RIYOM' },
    ]);
    const out = await runAskMapTool(s.client, 'fires_from_space', { lga: 'bokkos', since: iso(600) }, NOW);
    expect(out.result).toMatchObject({ detections: 2, night: 1, day: 1, low_confidence_not_counted: 1 });
    expect((out.result.listed as { lat: number }[])[0].lat).toBe(9.212);
    expect(out.result.freshness).toMatch(/NASA FIRMS fetch: last good run 25 minutes ago/);
    const nights = await runAskMapTool(s.client, 'fires_from_space', { lga: 'BOKKOS', since: iso(600), night_only: true }, NOW);
    expect(nights.result.detections).toBe(1);
  });

  it('says loudly when the feed is failing', async () => {
    const s = db();
    s.setRows('intel_ingest_runs', [
      { feed: 'FIRMS', ran_at: iso(10), ok: false, error: 'HTTP 500' },
      { feed: 'FIRMS', ran_at: iso(300), ok: true, error: null },
    ]);
    const out = await runAskMapTool(s.client, 'fires_from_space', { since: iso(600) }, NOW);
    expect(out.result.freshness).toMatch(/last good run 5 hours ago.*latest run, 10 minutes ago, FAILED/);
  });
});

describe('advisories', () => {
  it('lists advisories for the place asked, with their review state', async () => {
    const s = db();
    s.setRows('intel_advisories', [
      { kind: 'WARD_SILENCE', rule: 'SILENCE', geo_lga: 'RIYOM', geo_ward: 'RIYOM', headline: 'Riyom has gone quiet', status: 'NEW', created_at: iso(15), reviewed_at: null },
      { kind: 'UNUSUAL_NIGHT_FIRE', rule: 'RARE', geo_lga: 'BOKKOS', geo_ward: 'TOFF', headline: 'Night fires in Toff', status: 'ACKNOWLEDGED', created_at: iso(90), reviewed_at: iso(80) },
    ]);
    const out = await runAskMapTool(s.client, 'advisories', { lga: 'RIYOM', since: iso(600) }, NOW);
    expect(out.result).toMatchObject({ advisories: 1, by_kind: { WARD_SILENCE: 1 }, by_review: { NEW: 1 } });
    expect(String(out.result.source)).toMatch(/never confirmed events/);
  });
});

describe('find_place', () => {
  it('returns stored names and reads no data', async () => {
    const s = db();
    const out = await runAskMapTool(s.client, 'find_place', { name: 'Gindiri 2' }, NOW);
    expect(out.result).toEqual({ matches: [{ lga: 'MANGU', ward: 'GINDIRI  II' }] });
    expect(out.note).toBeNull();
    const nowhere = await runAskMapTool(s.client, 'find_place', { name: 'Kano' }, NOW);
    expect(nowhere.result.note).toMatch(/not a ward or LGA.*do not substitute/);
  });

  it('an unknown tool is an error, not a crash', async () => {
    const out = await runAskMapTool(makeSupabaseStub().client, 'drop_table', {}, NOW);
    expect(out).toMatchObject({ isError: true, result: { error: 'No tool called drop_table.' } });
  });
});
