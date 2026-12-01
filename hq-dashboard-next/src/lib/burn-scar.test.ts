// Burn-scar evidence. What must hold: the square is the size it says; the
// severity classes are Key & Benson's; the two images are the clearest either
// side of the incident, never one from the wrong side; the area is counted
// only on ground clear in both; and a missing or cloudy image is said, never
// read as "no burn".
import { describe, expect, it } from 'vitest';

import { png } from '@/test/png-encode';
import { buildBurnEvidence, MIN_CLEAR_SHARE } from './burn-scar-run';
import {
  areaAround,
  burnArea,
  classCounts,
  HIDDEN,
  pickScenes,
  pixelsAcross,
  severityOf,
  summarise,
  type Scene,
} from './burn-scar';
import { distanceKm } from './fire-corroboration';
import type { CdseClient, ProcessInput } from './copernicus';

const INCIDENT = '2026-03-10T14:00:00Z';
const NOW = Date.parse('2026-03-30T12:00:00Z');
const scene = (datetime: string, cloud: number, id = datetime): Scene => ({ datetime, cloud, id });

describe('areaAround', () => {
  it('is a square 3 km across, centred on the incident', () => {
    const [w, s, e, n] = areaAround(9.5, 9.0);
    expect(distanceKm(9.5, w, 9.5, e)).toBeCloseTo(3, 1);
    expect(distanceKm(s, 9.0, n, 9.0)).toBeCloseTo(3, 1);
    expect(pixelsAcross()).toBe(150);
  });
});

describe('severityOf', () => {
  it('uses the Key & Benson dNBR classes', () => {
    expect(severityOf(0.05)).toBe('UNBURNED');
    expect(severityOf(-0.3)).toBe('UNBURNED');
    expect(severityOf(0.1)).toBe('LOW');
    expect(severityOf(0.3)).toBe('MODERATE_LOW');
    expect(severityOf(0.5)).toBe('MODERATE_HIGH');
    expect(severityOf(0.7)).toBe('HIGH');
  });
});

describe('burnArea', () => {
  it('turns class counts into hectares at 20 m, and counts only clear ground', () => {
    // 20 m pixels are 0.04 ha. 100 low, 50 high, 850 unburned, 9000 hidden.
    const a = burnArea(classCounts(new Uint8Array([...Array(850).fill(0), ...Array(100).fill(1), ...Array(50).fill(4), ...Array(9000).fill(HIDDEN)])), 10_000);
    expect(a.byClass).toEqual({ UNBURNED: 34, LOW: 4, MODERATE_LOW: 0, MODERATE_HIGH: 0, HIGH: 2 });
    expect(a.burnedHa).toBe(6);
    expect(a.clearShare).toBe(0.1);
  });
});

describe('pickScenes', () => {
  it('takes the clearest image on each side, the closer one among equals', () => {
    const p = pickScenes(
      [
        scene('2026-02-20T10:00:00Z', 5),
        scene('2026-03-05T10:00:00Z', 5), // as clear, and closer: wins
        scene('2026-03-08T10:00:00Z', 30),
        scene('2026-03-15T10:00:00Z', 12),
        scene('2026-03-20T10:00:00Z', 2), // clearest after: wins over the closer cloudier one
      ],
      INCIDENT,
      NOW,
    );
    expect(p.before?.datetime).toBe('2026-03-05T10:00:00Z');
    expect(p.after?.datetime).toBe('2026-03-20T10:00:00Z');
    expect(p.missing).toEqual([]);
  });

  it('puts a pass earlier on the incident day before it, not after', () => {
    const p = pickScenes([scene('2026-03-10T10:00:00Z', 0), scene('2026-03-12T10:00:00Z', 0)], INCIDENT, NOW);
    expect(p.before?.datetime).toBe('2026-03-10T10:00:00Z');
    expect(p.after?.datetime).toBe('2026-03-12T10:00:00Z');
  });

  it('ignores cloudy scenes, and says which side is missing and whether to wait', () => {
    const p = pickScenes([scene('2026-03-01T10:00:00Z', 90), scene('2026-03-15T10:00:00Z', 95)], INCIDENT, NOW);
    expect(p.before).toBeNull();
    expect(p.after).toBeNull();
    expect(p.missing[0]).toContain('before the incident');
    expect(p.missing[1]).toContain('try again later');
  });

  it('never takes an "after" image from the future of the request', () => {
    const p = pickScenes([scene('2026-03-05T10:00:00Z', 0), scene('2026-04-02T10:00:00Z', 0)], INCIDENT, NOW);
    expect(p.after).toBeNull();
  });
});

describe('summarise', () => {
  it('says the area, the dates and how much was clear', () => {
    const a = burnArea([700, 100, 50, 25, 25], 1000);
    expect(summarise(a, scene('2026-03-05T10:00:00Z', 5), scene('2026-03-20T10:00:00Z', 2))).toBe(
      'About 8 ha burned between 5 Mar 2026 and 20 Mar 2026, 2 ha of it at moderate-high or high severity; 90% of the 3 km square was clear in both images.',
    );
  });

  it('says "no burned ground", with the dates, rather than nothing', () => {
    const a = burnArea([1000, 0, 0, 0, 0], 1000);
    expect(summarise(a, scene('2026-03-05T10:00:00Z', 5), scene('2026-03-20T10:00:00Z', 2))).toContain(
      'No burned ground detected between 5 Mar 2026 and 20 Mar 2026',
    );
  });
});

/** A stand-in Copernicus: the scenes it is given, and a class raster it is told. */
function fakeClient(scenes: Scene[], classRows: number[][]) {
  const calls: { size: number; inputs: ProcessInput[]; script: string }[] = [];
  const client: CdseClient = {
    searchScenes: async () => scenes,
    image: async (_bbox, size, inputs, script) => {
      calls.push({ size, inputs, script });
      return script.includes('sampleType: "UINT8"')
        ? new Uint8Array(png(classRows[0].length, classRows, 1, 0, [0]))
        : new Uint8Array([137, 80, 78, 71]);
    },
    terrain: async () => {
      throw new Error('burn evidence never asks for terrain');
    },
  };
  return { client, calls };
}

describe('buildBurnEvidence', () => {
  const where = { latitude: 9.5, longitude: 9.0, incidentAt: INCIDENT };
  const pair = [scene('2026-03-05T10:00:00Z', 3), scene('2026-03-20T10:00:00Z', 4)];

  it('compares the two chosen scenes and counts the area from the class raster', async () => {
    // 10 × 10 pixels: 20 high-severity, 80 unburned, all clear.
    const rows = Array.from({ length: 10 }, (_, y) => Array.from({ length: 10 }, () => (y < 2 ? 4 : 0)));
    const { client, calls } = fakeClient(pair, rows);
    const ev = await buildBurnEvidence(client, where, NOW);
    expect(ev.status).toBe('DONE');
    expect(ev.area?.burnedHa).toBe(0.8);
    expect(ev.summary).toContain('About 0.8 ha burned between 5 Mar 2026 and 20 Mar 2026');
    expect(calls).toHaveLength(4);
    // The fused requests name both scenes, before and after.
    const fused = calls.filter((c) => c.inputs.length === 2);
    expect(fused).toHaveLength(2);
    for (const c of fused) {
      expect(c.inputs.map((i) => i.id)).toEqual(['before', 'after']);
      expect(c.inputs[0].from < '2026-03-05T10:00:00Z' && c.inputs[0].to > '2026-03-05T10:00:00Z').toBe(true);
    }
  });

  it('says there is no evidence yet, and asks for no images, without a clear scene after', async () => {
    const { client, calls } = fakeClient([pair[0]], [[0]]);
    const ev = await buildBurnEvidence(client, where, NOW);
    expect(ev.status).toBe('NO_CLEAR_IMAGE');
    expect(ev.summary).toContain('try again later');
    expect(ev.images).toBeNull();
    expect(calls).toEqual([]);
  });

  it(`reports too little clear ground, not "no burn", below ${MIN_CLEAR_SHARE * 100}% clear`, async () => {
    const rows = Array.from({ length: 10 }, (_, y) => Array.from({ length: 10 }, () => (y < 1 ? 0 : HIDDEN)));
    const { client } = fakeClient(pair, rows);
    const ev = await buildBurnEvidence(client, where, NOW);
    expect(ev.status).toBe('TOO_CLOUDY');
    expect(ev.summary).toContain('Only 10% of the square was clear');
    expect(ev.summary).not.toContain('No burned ground');
  });
});
