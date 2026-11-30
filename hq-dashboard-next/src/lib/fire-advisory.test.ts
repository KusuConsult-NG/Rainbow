// Night-fire advisories. What must hold: no baseline, no advisories; day fires
// and low-confidence pixels never raise one; a ward that never burns at night
// in these weeks does, and a ward that always does only on a real surge.
import { describe, expect, it } from 'vitest';

import { BASELINE_CELL_DEG, type FireBaseline, type SparseCount } from './fire-baseline';
import {
  fireAdvisories,
  nightOf,
  RARE_MAX_YEARS,
  SURGE_FACTOR,
  SURGE_MIN_CELLS,
  type NightFire,
} from './fire-advisory';

const YEARS = [2019, 2020, 2021, 2022, 2023, 2024, 2025];

// 1 Dec 2026 is week 47 of the year (day 335): the history window is weeks 46-48.
const baseline = (wards: Record<string, SparseCount[]>): FireBaseline => ({
  version: 1,
  generated_at: '2026-11-30T00:00:00Z',
  method: { unit: '', cell_deg: BASELINE_CELL_DEG, confidence: ['nominal', 'high'], week: '', sources: [] },
  years: YEARS,
  coverage: {},
  totals: { detections: 0, low_confidence: 0, outside_years: 0, outside_plateau: 0, cell_days: 0 },
  wards: Object.fromEntries(Object.entries(wards).map(([k, N]) => [k, { D: [], N }])),
  lgas: {},
});

// A night fire at 01:30 Nigerian time on 2 Dec = the night of 1 Dec.
const fire = (i: number, over: Partial<NightFire> = {}): NightFire => ({
  latitude: 9.5 + i * 0.01, // a different ~440 m cell each
  longitude: 9.0,
  observed_at: '2026-12-02T00:30:00Z',
  confidence: 'nominal',
  daynight: 'N',
  geo_lga: 'MANGU',
  geo_ward: 'GINDIRI  II',
  ...over,
});

describe('nightOf', () => {
  it('puts the passes after midnight in the night that began the evening before', () => {
    expect(nightOf('2026-12-02T00:30:00Z')).toBe('2026-12-01'); // 01:30 local
    expect(nightOf('2026-12-02T02:40:00Z')).toBe('2026-12-01'); // 03:40 local
    expect(nightOf('2026-12-01T20:00:00Z')).toBe('2026-12-01'); // 21:00 local
    expect(nightOf('2026-12-02T12:00:00Z')).toBe('2026-12-02'); // 13:00 local, the next night
  });
});

describe('fireAdvisories', () => {
  it('raises nothing without a baseline: no history, no "unusual"', () => {
    expect(fireAdvisories([fire(0)], null)).toEqual([]);
  });

  it('raises RARE for a night fire in a ward that never burns at night in these weeks', () => {
    const [a, ...rest] = fireAdvisories([fire(0)], baseline({}));
    expect(rest).toEqual([]);
    expect(a.rule).toBe('RARE');
    expect(a.night_of).toBe('2026-12-01');
    expect(a.fire_cells).toBe(1);
    expect(a.evidence.history).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(a.headline).toBe(
      '1 night fire cell in GINDIRI  II (MANGU) on the night of 1 Dec. In 2019–2025 this ward had no night fires at this time of year.',
    );
  });

  it(`still calls it RARE when the ward burned at night in only ${RARE_MAX_YEARS} of the years`, () => {
    const b = baseline({ 'MANGU|GINDIRI  II': [[47, 3, 2]] });
    const [a] = fireAdvisories([fire(0)], b);
    expect(a.rule).toBe('RARE');
    expect(a.evidence.years_with_night_fire).toBe(1);
    expect(a.headline).toContain('in only 1 of 7 years');
  });

  it('finds the ward however its name is spaced or cased', () => {
    const b = baseline({ 'MANGU|GINDIRI II': [[46, 0, 3], [47, 2, 3], [48, 5, 3]] });
    expect(fireAdvisories([fire(0, { geo_ward: 'Gindiri  II', geo_lga: 'mangu' })], b)).toEqual([]);
  });

  it('stays quiet for a ward that burns at night every year at this time, until a real surge', () => {
    // Night fires in all seven years, 21 cells over the three weeks at most:
    // a busiest-year average of 1 a night.
    const b = baseline({ 'MANGU|GINDIRI  II': YEARS.map((_, y) => [47, y, y === 4 ? 21 : 5] as SparseCount) });
    const two = [fire(0), fire(1)];
    expect(fireAdvisories(two, b)).toEqual([]);

    const surge = Array.from({ length: Math.max(SURGE_MIN_CELLS, SURGE_FACTOR) }, (_, i) => fire(i));
    const [a] = fireAdvisories(surge, b);
    expect(a.rule).toBe('SURGE');
    expect(a.evidence.busiest_year_nightly_avg).toBe(1);
    expect(a.headline).toContain('3 times its busiest year');
  });

  it('never raises one for a day fire or a low-confidence pixel', () => {
    expect(
      fireAdvisories(
        [fire(0, { daynight: 'D', observed_at: '2026-12-01T12:40:00Z' }), fire(1, { confidence: 'low' })],
        baseline({}),
      ),
    ).toEqual([]);
  });

  it('counts a cell once a night, however many passes and satellites saw it', () => {
    const [a] = fireAdvisories(
      [fire(0), fire(0, { observed_at: '2026-12-02T02:10:00Z' }), fire(0, { latitude: 9.5001 })],
      baseline({}),
    );
    expect(a.fire_cells).toBe(1);
    expect(a.first_seen_at).toBe('2026-12-02T00:30:00Z');
    expect(a.last_seen_at).toBe('2026-12-02T02:10:00Z');
  });

  it('keeps wards and nights apart, and puts the most fire first', () => {
    const out = fireAdvisories(
      [
        fire(0),
        fire(1, { geo_ward: 'GINDIRI I' }),
        fire(2, { geo_ward: 'GINDIRI I' }),
        fire(3, { observed_at: '2026-12-03T00:30:00Z' }),
      ],
      baseline({}),
    );
    expect(out.map((a) => [a.geo_ward, a.night_of, a.fire_cells])).toEqual([
      ['GINDIRI I', '2026-12-01', 2],
      ['GINDIRI  II', '2026-12-01', 1],
      ['GINDIRI  II', '2026-12-02', 1],
    ]);
  });

  it('skips a fire with no ward: it cannot be compared with a ward it is not in', () => {
    expect(fireAdvisories([fire(0, { geo_ward: null })], baseline({}))).toEqual([]);
  });

  it('places the advisory at the middle of the night’s fires', () => {
    const [a] = fireAdvisories([fire(0), fire(2)], baseline({}));
    expect(a.latitude).toBe(9.51);
    expect(a.longitude).toBe(9);
  });
});
