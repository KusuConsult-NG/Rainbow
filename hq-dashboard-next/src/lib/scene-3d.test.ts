// The ground under an incident. What must hold: the square is 6 km; terrain
// is read as whole metres from two bytes; the ground image is the newest
// clear pass, else the least cloudy with the reason said; OpenStreetMap
// shapes are read safely and capped; each part can fail alone and the
// failure is said, never hidden.
import { describe, expect, it } from 'vitest';

import type { Scene } from './burn-scar';
import type { CdseClient } from './copernicus';
import { png } from '@/test/png-encode';
import {
  buildGroundScene,
  decodeTerrain,
  MAX_BUILDINGS,
  overpassQuery,
  parseOverpass,
  pickDrape,
  sceneBox,
  TERRAIN_EVALSCRIPT,
  type OsmLayer,
} from './scene-3d';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const scene = (datetime: string, cloud: number): Scene => ({ id: `S2_${datetime}`, datetime, cloud });

describe('sceneBox', () => {
  it('is a square about 6 km across', () => {
    const [w, s, e, n] = sceneBox(9.5, 9.0);
    expect((n - s) * 111_320).toBeCloseTo(6000, -1);
    expect((e - w) * 111_320 * Math.cos((9.5 * Math.PI) / 180)).toBeCloseTo(6000, -1);
  });
});

describe('decodeTerrain', () => {
  it('reads metres as high byte times 256 plus low byte', () => {
    // 2x1 RGB: 1250 m and 890 m.
    const bytes = new Uint8Array(png(2, [[4, 226, 0, 3, 122, 0]], 3, 2, [0]));
    expect(decodeTerrain(bytes)).toEqual({ width: 2, height: 1, metres: [1250, 890] });
  });

  it('asks Copernicus for those two bytes', () => {
    expect(TERRAIN_EVALSCRIPT).toContain('Math.floor(m / 256), m % 256');
  });
});

describe('pickDrape', () => {
  it('takes the newest pass with 20% cloud or less', () => {
    const pick = pickDrape([scene('2026-11-20T10:00:00Z', 5), scene('2026-11-28T10:00:00Z', 15), scene('2026-11-30T10:00:00Z', 80)], NOW);
    expect(pick).toEqual({ scene: scene('2026-11-28T10:00:00Z', 15), note: null });
  });

  it('falls back to the least cloudy and says so', () => {
    const pick = pickDrape([scene('2026-11-20T10:00:00Z', 45), scene('2026-11-28T10:00:00Z', 70)], NOW);
    expect(pick.scene?.cloud).toBe(45);
    expect(pick.note).toMatch(/least cloudy \(45% cloud\)/);
  });

  it('says when there is no pass at all, and ignores a future one', () => {
    expect(pickDrape([scene('2026-12-05T10:00:00Z', 1)], NOW)).toMatchObject({ scene: null, note: expect.stringMatching(/no Sentinel-2 pass/) });
  });
});

describe('OpenStreetMap', () => {
  it('asks for roads and buildings in south-west-north-east order', () => {
    expect(overpassQuery([9.0, 9.5, 9.1, 9.6])).toContain('way["highway"](9.5,9,9.6,9.1)');
  });

  it('reads roads and buildings and skips anything malformed', () => {
    const layer = parseOverpass({
      elements: [
        { type: 'way', tags: { highway: 'primary' }, geometry: [{ lat: 9.5, lon: 9.0 }, { lat: 9.51, lon: 9.01 }] },
        { type: 'way', tags: { building: 'yes' }, geometry: [{ lat: 9.5, lon: 9 }, { lat: 9.5, lon: 9.001 }, { lat: 9.501, lon: 9.001 }, { lat: 9.5, lon: 9 }] },
        { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 9.5, lon: 9.0 }] },
        { type: 'way', tags: { building: 'yes' }, geometry: [{ lat: 'x', lon: 9 }] },
        { type: 'node', tags: { highway: 'crossing' } },
        null,
      ],
    });
    expect(layer.roads).toEqual([{ kind: 'primary', path: [[9.0, 9.5], [9.01, 9.51]] }]);
    expect(layer.buildings).toHaveLength(1);
    expect(layer.truncated).toBe(false);
    expect(parseOverpass('not json').roads).toEqual([]);
  });

  it('caps the buildings and says it did', () => {
    const ring = [{ lat: 9.5, lon: 9 }, { lat: 9.5, lon: 9.001 }, { lat: 9.501, lon: 9.001 }, { lat: 9.5, lon: 9 }];
    const elements = Array.from({ length: MAX_BUILDINGS + 3 }, () => ({ type: 'way', tags: { building: 'yes' }, geometry: ring }));
    const layer = parseOverpass({ elements });
    expect(layer.buildings).toHaveLength(MAX_BUILDINGS);
    expect(layer.truncated).toBe(true);
  });
});

describe('buildGroundScene', () => {
  const terrainPng = new Uint8Array(png(2, [[0, 200, 0, 1, 0, 0], [0, 210, 0, 1, 10, 0]], 3, 2, [0, 0]));
  const roads: OsmLayer = { roads: [{ kind: 'primary', path: [[9, 9.5], [9.01, 9.51]] }], buildings: [], truncated: false };

  function cdse(over: Partial<CdseClient> = {}) {
    const asked: { what: string; inputs?: unknown }[] = [];
    const client: CdseClient = {
      searchScenes: async () => [scene('2026-11-28T10:12:00Z', 8)],
      image: async (_b, _s, inputs) => {
        asked.push({ what: 'image', inputs });
        return new Uint8Array([137, 80, 78, 71]);
      },
      terrain: async () => {
        asked.push({ what: 'terrain' });
        return terrainPng;
      },
      ...over,
    };
    return { client, asked };
  }

  it('builds terrain, the ground image from the chosen pass\'s day, and roads', async () => {
    const { client, asked } = cdse();
    const g = await buildGroundScene(client, { latitude: 9.5, longitude: 9.0 }, NOW, async () => roads);
    expect(g.terrain).toEqual({ width: 2, height: 2, metres: [200, 256, 210, 266] });
    expect(g.image?.scene.datetime).toBe('2026-11-28T10:12:00Z');
    expect(asked.find((a) => a.what === 'image')?.inputs).toEqual([{ from: '2026-11-28T00:00:00Z', to: '2026-11-28T23:59:59Z' }]);
    expect(g.osm).toBe(roads);
    expect(g.notes).toEqual([]);
  });

  it('without Copernicus, still draws roads, flat, and says why', async () => {
    const g = await buildGroundScene(null, { latitude: 9.5, longitude: 9.0 }, NOW, async () => roads);
    expect(g.terrain).toBeNull();
    expect(g.image).toBeNull();
    expect(g.osm).toBe(roads);
    expect(g.notes.join(' ')).toMatch(/drawn flat: Copernicus is not configured/);
  });

  it('says what failed and keeps what worked', async () => {
    const { client } = cdse({
      terrain: async () => {
        throw new Error('Copernicus terrain request failed (500)');
      },
    });
    const g = await buildGroundScene(client, { latitude: 9.5, longitude: 9.0 }, NOW, async () => {
      throw new Error('OpenStreetMap (Overpass) answered 429');
    });
    expect(g.terrain).toBeNull();
    expect(g.image).not.toBeNull();
    expect(g.osm).toBeNull();
    expect(g.notes).toEqual([
      'Terrain could not be fetched, so the ground is drawn flat: Copernicus terrain request failed (500).',
      'Roads and buildings could not be fetched: OpenStreetMap (Overpass) answered 429.',
    ]);
  });

  it('says when the map is empty there', async () => {
    const { client } = cdse();
    const g = await buildGroundScene(client, { latitude: 9.5, longitude: 9.0 }, NOW, async () => ({ roads: [], buildings: [], truncated: false }));
    expect(g.notes).toEqual(['OpenStreetMap has no roads or buildings mapped in this square.']);
  });
});
