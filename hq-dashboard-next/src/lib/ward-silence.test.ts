// "Ward gone quiet". What must hold: a ward that drops while its neighbours
// carry on raises one; a region that dips together (night, a mast) does not;
// a small ward, or one with nobody around it to compare with, does not; and
// the window still filling is never judged.
import { describe, expect, it } from 'vitest';

import { distanceKm } from './fire-corroboration';
import { geoKey } from './geo-key';
import { wardCentroids, type WardCentroid } from './ward_centroids';
import {
  DROP,
  MIN_USUAL,
  NEIGHBOUR_KM,
  quietWards,
  USUAL_WINDOWS,
  WINDOW_MS,
  windowOf,
  type CheckInCount,
} from './ward-silence';

// 02:20 WAT on 2 Dec 2026 = 01:20 UTC. The last complete window is 01:00–01:15 UTC.
const NOW = Date.parse('2026-12-02T01:20:00Z');
const LATEST = windowOf(NOW) - WINDOW_MS;

// A ward with at least three others within the neighbour distance.
const target = wardCentroids.find(
  (w) => wardCentroids.filter((o) => o !== w && distanceKm(w.lat, w.lng, o.lat, o.lng) <= NEIGHBOUR_KM).length >= 3,
)!;
const near = wardCentroids
  .filter((o) => o !== target && distanceKm(target.lat, target.lng, o.lat, o.lng) <= NEIGHBOUR_KM)
  .slice(0, 3);

/** Rows for one ward: `usual` phones in each of the six windows before, `now` in the latest. */
function ward(w: WardCentroid, usual: number, now: number): CheckInCount[] {
  const row = (t: number, phones: number): CheckInCount => ({
    bucket: new Date(t).toISOString(),
    lga_key: geoKey(w.lga),
    ward_key: geoKey(w.ward),
    geo_lga: w.lga,
    geo_ward: w.ward,
    phones,
  });
  const before = Array.from({ length: USUAL_WINDOWS }, (_, i) => row(LATEST - (USUAL_WINDOWS - i) * WINDOW_MS, usual));
  return now > 0 ? [...before, row(LATEST, now)] : before;
}

const neighboursNormal = () => near.flatMap((w) => ward(w, 20, 19));

describe('quietWards', () => {
  it('raises one when a ward drops and the wards around it carry on', () => {
    const [a, ...rest] = quietWards([...ward(target, 30, 4), ...neighboursNormal()], NOW);
    expect(rest).toEqual([]);
    expect(a.geo_ward).toBe(target.ward);
    expect(a.kind).toBe('WARD_SILENCE');
    expect(a.evidence.phones_now).toBe(4);
    expect(a.evidence.usual).toBe(30);
    expect(a.night_of).toBe('2026-12-02');
    expect(a.latitude).toBe(target.lat);
    expect(a.headline).toContain(`4 of the usual 30 phones in ${target.ward} (${target.lga}) checked in at 02:00 WAT`);
    expect(a.headline).toContain('A mast or power fault can look the same');
  });

  it('counts a ward with no check-ins at all in the window as zero, the deepest silence', () => {
    const [a] = quietWards([...ward(target, 30, 0), ...neighboursNormal()], NOW);
    expect(a.evidence.phones_now).toBe(0);
  });

  it('stays quiet when the whole area dips together: that is the night, or a mast', () => {
    const allDown = near.flatMap((w) => ward(w, 20, 5));
    expect(quietWards([...ward(target, 30, 4), ...allDown], NOW)).toEqual([]);
  });

  it(`stays quiet for a drop of less than ${DROP * 100}%`, () => {
    expect(quietWards([...ward(target, 30, 15), ...neighboursNormal()], NOW)).toEqual([]);
  });

  it(`stays quiet for a ward with fewer than ${MIN_USUAL} phones usually`, () => {
    expect(quietWards([...ward(target, MIN_USUAL - 1, 0), ...neighboursNormal()], NOW)).toEqual([]);
  });

  it('stays quiet with fewer than two neighbours on record: nothing to compare with', () => {
    expect(quietWards([...ward(target, 30, 0), ...ward(near[0], 20, 19)], NOW)).toEqual([]);
  });

  it('never judges the window the phones are in now, which is still filling', () => {
    // Only a handful so far in the current window, everyone normal in the last complete one.
    const current = (w: WardCentroid, phones: number): CheckInCount => ({
      bucket: new Date(windowOf(NOW)).toISOString(),
      lga_key: geoKey(w.lga),
      ward_key: geoKey(w.ward),
      geo_lga: w.lga,
      geo_ward: w.ward,
      phones,
    });
    expect(quietWards([...ward(target, 30, 29), current(target, 2), ...neighboursNormal()], NOW)).toEqual([]);
  });
});
