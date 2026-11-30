// The seasonal fire baseline. What it must get right: a cell-day is counted
// once however many pixels or satellites saw it, nothing outside the years or
// the state leaks in, and a week's history wraps over the new year.
import { describe, expect, it } from 'vitest';

import {
  buildBaseline,
  cellOf,
  weekHistory,
  weekOfYear,
  type BaselineDetection,
  type Place,
} from './fire-baseline';
import { placeInPlateau } from './fire-place';

const det = (over: Partial<BaselineDetection> = {}): BaselineDetection => ({
  latitude: 9.9,
  longitude: 8.86,
  observed_at: '2024-03-01T00:30:00Z',
  confidence: 'nominal',
  daynight: 'N',
  ...over,
});

// A place function that puts everything in one ward, so the tests are about
// counting, not geography.
const oneWard: Place = () => ({ lga: 'JOS NORTH', ward: "NARAGUTA 'A'" });

const build = (detections: BaselineDetection[], place: Place = oneWard, years = [2023, 2024]) =>
  buildBaseline({ detections, years, sources: ['VIIRS_SNPP_SP'], coverage: {}, place, generatedAt: '2026-11-30T00:00:00Z' });

describe('weekOfYear', () => {
  it('numbers weeks from 0 on 1 January', () => {
    expect(weekOfYear('2024-01-01')).toBe(0);
    expect(weekOfYear('2024-01-07')).toBe(0);
    expect(weekOfYear('2024-01-08')).toBe(1);
    expect(weekOfYear('2024-03-01T00:30:00Z')).toBe(8);
  });

  it('puts the last days of the year, leap or not, in week 51', () => {
    expect(weekOfYear('2023-12-24')).toBe(51);
    expect(weekOfYear('2023-12-31')).toBe(51);
    expect(weekOfYear('2024-12-31')).toBe(51);
  });

  it('refuses a malformed date rather than filing it in week 0', () => {
    expect(() => weekOfYear('yesterday')).toThrow();
  });
});

describe('cellOf', () => {
  it('puts two pixels of one fire in one cell, and a fire 1 km away in another', () => {
    expect(cellOf(9.9001, 8.8601)).toBe(cellOf(9.9021, 8.8621));
    expect(cellOf(9.9001, 8.8601)).not.toBe(cellOf(9.9101, 8.8601));
  });
});

describe('buildBaseline', () => {
  it('counts a cell-day once, however many pixels and satellites saw it', () => {
    const b = build([
      det(),
      det({ latitude: 9.9005 }), // the next pixel of the same fire
      det({ observed_at: '2024-03-01T01:20:00Z' }), // the second satellite, the same night
    ]);
    expect(b.totals.cell_days).toBe(1);
    expect(b.wards["JOS NORTH|NARAGUTA 'A'"].N).toEqual([[8, 1, 1]]);
  });

  it('counts day and night separately, and a second day again', () => {
    const b = build([
      det(),
      det({ daynight: 'D', observed_at: '2024-03-01T12:40:00Z' }),
      det({ observed_at: '2024-03-02T00:30:00Z' }),
    ]);
    const w = b.wards["JOS NORTH|NARAGUTA 'A'"];
    expect(w.N).toEqual([[8, 1, 2]]);
    expect(w.D).toEqual([[8, 1, 1]]);
    expect(b.lgas['JOS NORTH'].N).toEqual([[8, 1, 2]]);
  });

  it('leaves out low confidence, other years and points outside the state, and says how many', () => {
    const outside: Place = (lat) => (lat > 10 ? null : { lga: 'JOS NORTH', ward: "NARAGUTA 'A'" });
    const b = build(
      [
        det({ confidence: 'low' }),
        det({ observed_at: '2019-03-01T00:30:00Z' }),
        det({ latitude: 10.5 }),
        det(),
      ],
      outside,
    );
    expect(b.totals).toEqual({ detections: 4, low_confidence: 1, outside_years: 1, outside_plateau: 1, cell_days: 1 });
  });

  it('places a real Jos fire in its real ward', () => {
    const b = build([det({ latitude: 9.8965, longitude: 8.8583 })], placeInPlateau);
    expect(Object.keys(b.lgas)).toEqual(['JOS NORTH']);
    expect(Object.keys(b.wards)).toHaveLength(1);
    expect(Object.keys(b.wards)[0].startsWith('JOS NORTH|')).toBe(true);
  });

  it('records the method, so a reader knows what a count means', () => {
    const b = build([]);
    expect(b.method.confidence).toEqual(['nominal', 'high']);
    expect(b.method.sources).toEqual(['VIIRS_SNPP_SP']);
    expect(b.years).toEqual([2023, 2024]);
  });
});

describe('weekHistory', () => {
  const b = build([
    det({ observed_at: '2023-12-30T00:30:00Z' }), // week 51, 2023
    det({ observed_at: '2024-01-02T00:30:00Z' }), // week 0, 2024
    det({ observed_at: '2024-01-03T00:30:00Z' }),
    det({ observed_at: '2024-06-01T00:30:00Z' }), // week 21, far away
  ]);
  const ward = b.wards["JOS NORTH|NARAGUTA 'A'"];

  it('gives one count per year, zeros included', () => {
    expect(weekHistory(ward, 'N', 0, 2, 0)).toEqual([0, 2]);
    expect(weekHistory(ward, 'D', 0, 2, 0)).toEqual([0, 0]);
  });

  it('widens over the new year: late December is next to early January', () => {
    expect(weekHistory(ward, 'N', 0, 2, 1)).toEqual([1, 2]);
  });

  it('reads an unknown ward as a quiet one', () => {
    expect(weekHistory(undefined, 'N', 10, 3)).toEqual([0, 0, 0]);
  });
});
