// The 3D view's arithmetic. What must hold: the ground height at a point is
// read from the right samples; the mesh and everything placed on it use the
// same heights, so nothing floats or sinks; slopes light as slopes; the
// replay is in time order, skips what has no time and says which report had
// no GPS fix; an open incident replays to now.
import { describe, expect, it } from 'vitest';

import { ageText, densify, elevationAt, relief, replayEvents, replaySpan, shownAt, terrainMesh, type Bbox, type TerrainGrid } from './scene-mesh';

const BOX: Bbox = [9.0, 9.5, 9.03, 9.53];
// 3x3, north row first: 100 m across the north, rising to 160 m on the south-east.
const GRID: TerrainGrid = { width: 3, height: 3, metres: [100, 100, 100, 100, 120, 140, 100, 140, 160] };

describe('elevationAt', () => {
  it('reads corners, the middle and between samples', () => {
    expect(elevationAt(GRID, BOX, 9.0, 9.53)).toBe(100); // north-west corner
    expect(elevationAt(GRID, BOX, 9.03, 9.5)).toBe(160); // south-east corner
    expect(elevationAt(GRID, BOX, 9.015, 9.515)).toBeCloseTo(120); // middle
    expect(elevationAt(GRID, BOX, 9.0225, 9.515)).toBeCloseTo(130); // halfway between middle and east-middle
  });

  it('is null outside the box', () => {
    expect(elevationAt(GRID, BOX, 8.99, 9.51)).toBeNull();
    expect(elevationAt(GRID, BOX, 9.01, 9.6)).toBeNull();
  });

  it('knows the relief', () => {
    expect(relief(GRID)).toEqual({ low: 100, high: 160 });
  });
});

describe('terrainMesh', () => {
  it('has a vertex per sample, two triangles per cell, and is anchored in the middle', () => {
    const m = terrainMesh(GRID, BOX, 2);
    expect(m.attributes.POSITION.value).toHaveLength(9 * 3);
    expect(m.attributes.TEXCOORD_0.value).toHaveLength(9 * 2);
    expect(m.indices.value).toHaveLength(4 * 6);
    expect(m.anchor[0]).toBeCloseTo(9.015);
    expect(m.anchor[1]).toBeCloseTo(9.515);
    // The middle vertex sits on the anchor, 20 m above the lowest ground, doubled.
    const p = m.attributes.POSITION.value;
    expect(p[4 * 3]).toBeCloseTo(0);
    expect(p[4 * 3 + 1]).toBeCloseTo(0);
    expect(p[4 * 3 + 2]).toBeCloseTo(40);
    // The box is about 3.3 km wide and 3.3 km tall in metres.
    expect(p[2 * 3] - p[0]).toBeGreaterThan(3200);
    expect(p[1] - p[6 * 3 + 1]).toBeGreaterThan(3300);
  });

  it('places things at the same height as the ground under them, at any exaggeration', () => {
    for (const x of [1, 1.5, 3]) {
      const m = terrainMesh(GRID, BOX, x);
      const z = m.attributes.POSITION.value[8 * 3 + 2]; // south-east vertex
      expect(m.heightAt(9.03, 9.5)).toBeCloseTo(z);
      expect(m.heightAt(9.0, 9.53)).toBe(0);
    }
    expect(terrainMesh(GRID, BOX).heightAt(10, 10)).toBe(0);
  });

  it('lights flat ground from straight up and tilts the normal down a slope', () => {
    const flat = terrainMesh({ width: 2, height: 2, metres: [5, 5, 5, 5] }, BOX);
    expect(Array.from(flat.attributes.NORMAL.value.slice(0, 3))).toEqual([-0, -0, 1]);
    // Ground rising to the east: the normal leans west (negative x).
    const east = terrainMesh({ width: 2, height: 2, metres: [0, 100, 0, 100] }, BOX);
    expect(east.attributes.NORMAL.value[0]).toBeLessThan(0);
    expect(Math.abs(east.attributes.NORMAL.value[1])).toBeLessThan(1e-6);
  });

  it('refuses an incomplete grid', () => {
    expect(() => terrainMesh({ width: 3, height: 3, metres: [1, 2] }, BOX)).toThrow(/incomplete/);
  });
});

describe('densify', () => {
  it('puts a point at least every 30 m, keeping the ends', () => {
    const path: [number, number][] = [[9.0, 9.5], [9.0, 9.501]]; // about 111 m north
    const d = densify(path);
    expect(d).toHaveLength(5); // four steps of under 30 m
    expect(d[0]).toEqual([9.0, 9.5]);
    expect(d.at(-1)).toEqual([9.0, 9.501]);
  });

  it('leaves a single point alone', () => {
    expect(densify([[9, 9.5]])).toEqual([[9, 9.5]]);
  });
});

describe('the replay', () => {
  const input = {
    reports: [
      { id: 'r2', latitude: 9.51, longitude: 9.01, created_at: '2026-12-01T18:10:00Z', channel: 'USSD', category: 'KIDNAP' },
      { id: 'r1', latitude: 9.51, longitude: 9.01, created_at: '2026-12-01T18:00:00Z', channel: 'APP', category: 'KIDNAP' },
      { id: 'r3', latitude: null, longitude: null, created_at: '2026-12-01T18:20:00Z', channel: 'SMS', category: 'KIDNAP' },
      { id: 'bad', latitude: 9.5, longitude: 9.0, created_at: 'yesterday' },
    ],
    route: [
      { latitude: 9.511, longitude: 9.011, recorded_at: '2026-12-01T18:05:00Z' },
      { latitude: 9.512, longitude: 9.012, recorded_at: '2026-12-01T18:15:00Z' },
    ],
    fires: [{ latitude: 9.52, longitude: 9.02, observed_at: '2026-12-01T21:30:00Z', daynight: 'N', confidence: 'high' }],
    log: [{ timestamp: '2026-12-01T18:12:00Z', type: 'DISPATCH', role: 'HQ_COMMAND' }],
  };

  it('puts every event in time order and leaves out what has no time', () => {
    const events = replayEvents(input);
    expect(events.map((e) => e.kind)).toEqual(['REPORT', 'ROUTE', 'REPORT', 'LOG', 'ROUTE', 'REPORT', 'FIRE']);
    expect(events[0].label).toBe('Report 1 (KIDNAP, APP)');
    expect(events[5].label).toMatch(/no GPS fix$/);
    expect(events[5].lat).toBeUndefined();
    expect(events[3].label).toBe('Dispatch (HQ_COMMAND)');
    expect(events[6].label).toBe('Fire seen from space (night, high confidence)');
  });

  it('runs a closed incident to its last event, and an open one to now', () => {
    const events = replayEvents(input);
    const last = Date.parse('2026-12-01T21:30:00Z');
    const now = Date.parse('2026-12-01T23:00:00Z');
    expect(replaySpan(events, false, now)).toEqual({ from: Date.parse('2026-12-01T18:00:00Z'), to: last });
    expect(replaySpan(events, true, now)?.to).toBe(now);
    expect(replaySpan([], true, now)).toBeNull();
  });

  it('shows what had happened by a time', () => {
    const events = replayEvents(input);
    expect(shownAt(events, Date.parse('2026-12-01T18:06:00Z')).map((e) => e.kind)).toEqual(['REPORT', 'ROUTE']);
  });

  it('says how old something is', () => {
    expect(ageText(5 * 60_000)).toBe('5 min');
    expect(ageText(190 * 60_000)).toBe('3 h 10 min');
    expect(ageText(7 * 86_400_000 + 3_600_000)).toBe('7 d 1 h');
  });
});
