/**
 * The ground under an incident, for the 3D view: terrain, the latest clear
 * satellite image, and the roads and buildings OpenStreetMap has mapped.
 *
 * Intelligence layer, phase 3 (the plan's seventh component). A 6 km square
 * around the incident:
 *
 *   * terrain: the Copernicus DEM, GLO-30 (30 m), through the same Copernicus
 *     Data Space account as the burn evidence (lib/copernicus.ts). Elevation
 *     arrives as a PNG whose red channel is the high byte and green the low
 *     byte of whole metres;
 *   * ground: the newest Sentinel-2 image with 20% cloud or less in the last
 *     120 days (else the least cloudy, and the view says so). It is days or
 *     weeks old, never live, and the view prints its capture date;
 *   * roads and buildings: OpenStreetMap through the public Overpass API,
 *     where volunteers have mapped them. ODbL: the view credits
 *     "© OpenStreetMap contributors".
 *
 * Each part can fail on its own; what failed is said in `notes`, and the rest
 * is still drawn. Nothing about the incident's people goes to either
 * service: only the square.
 */

import { TRUE_COLOUR_EVALSCRIPT, type Scene } from './burn-scar';
import type { CdseClient } from './copernicus';
import { readPngChannel } from './png';
import type { Bbox, TerrainGrid } from './scene-mesh';

/** Half the side of the square, in metres. */
export const SCENE_HALF_M = 3000;
/** Terrain samples across: 30 m apart over 6 km, the DEM's own resolution. */
export const TERRAIN_PX = 200;
/** Ground image pixels across: 10 m, Sentinel-2's own resolution. */
export const IMAGE_PX = 600;
export const DRAPE_LOOKBACK_DAYS = 120;
export const DRAPE_MAX_CLOUD = 20;
export const MAX_ROADS = 1500;
export const MAX_BUILDINGS = 4000;
export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

const DAY = 86_400_000;

export const TERRAIN_EVALSCRIPT = `//VERSION=3
function setup() {
  return { input: ["DEM"], output: { bands: 3, sampleType: "UINT8" } };
}
function evaluatePixel(s) {
  var m = Math.max(0, Math.min(65535, Math.round(s.DEM)));
  return [Math.floor(m / 256), m % 256, 0];
}`;

/** The square around a point. */
export function sceneBox(lat: number, lng: number, halfM = SCENE_HALF_M): Bbox {
  const dLat = halfM / 111_320;
  const dLng = halfM / (111_320 * Math.cos((lat * Math.PI) / 180));
  const r = (x: number) => Math.round(x * 1e6) / 1e6;
  return [r(lng - dLng), r(lat - dLat), r(lng + dLng), r(lat + dLat)];
}

/** Metres from a terrain PNG: red is the high byte, green the low. */
export function decodeTerrain(png: Uint8Array): TerrainGrid {
  const hi = readPngChannel(png, 0);
  const lo = readPngChannel(png, 1);
  const metres = new Array<number>(hi.values.length);
  for (let k = 0; k < metres.length; k += 1) metres[k] = hi.values[k] * 256 + lo.values[k];
  return { width: hi.width, height: hi.height, metres };
}

/** The scene to drape: newest clear one, else the least cloudy, with why. */
export function pickDrape(scenes: Scene[], now: number): { scene: Scene | null; note: string | null } {
  const past = scenes.filter((s) => Date.parse(s.datetime) <= now);
  if (past.length === 0) return { scene: null, note: `no Sentinel-2 pass in the last ${DRAPE_LOOKBACK_DAYS} days` };
  const clear = past.filter((s) => s.cloud <= DRAPE_MAX_CLOUD).sort((a, b) => Date.parse(b.datetime) - Date.parse(a.datetime));
  if (clear.length > 0) return { scene: clear[0], note: null };
  const least = [...past].sort((a, b) => a.cloud - b.cloud)[0];
  return {
    scene: least,
    note: `no pass with ${DRAPE_MAX_CLOUD}% cloud or less in ${DRAPE_LOOKBACK_DAYS} days; the ground image is the least cloudy (${Math.round(least.cloud)}% cloud)`,
  };
}

// ── OpenStreetMap ───────────────────────────────────────────────────────────

export interface Road {
  kind: string;
  path: [number, number][];
}

export interface Building {
  ring: [number, number][];
}

export interface OsmLayer {
  roads: Road[];
  buildings: Building[];
  truncated: boolean;
}

/** The Overpass query: roads and buildings in the square, with their shapes. */
export function overpassQuery(bbox: Bbox): string {
  const [w, s, e, n] = bbox;
  const box = `${s},${w},${n},${e}`;
  return `[out:json][timeout:25];(way["highway"](${box});way["building"](${box}););out geom ${MAX_ROADS + MAX_BUILDINGS};`;
}

interface OverpassWay {
  type?: string;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
}

/** Roads and buildings from an Overpass answer; anything malformed is skipped. */
export function parseOverpass(body: unknown): OsmLayer {
  const elements = ((body as { elements?: OverpassWay[] })?.elements ?? []).filter((el) => el?.type === 'way');
  const roads: Road[] = [];
  const buildings: Building[] = [];
  let truncated = false;
  for (const el of elements) {
    const pts = (el.geometry ?? [])
      .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
      .map((g) => [g.lon, g.lat] as [number, number]);
    if (el.tags?.building) {
      if (pts.length < 4) continue;
      if (buildings.length >= MAX_BUILDINGS) {
        truncated = true;
        continue;
      }
      buildings.push({ ring: pts });
    } else if (el.tags?.highway) {
      if (pts.length < 2) continue;
      if (roads.length >= MAX_ROADS) {
        truncated = true;
        continue;
      }
      roads.push({ kind: el.tags.highway, path: pts });
    }
  }
  return { roads, buildings, truncated };
}

export async function fetchOsm(bbox: Bbox, fetchImpl: typeof fetch = fetch): Promise<OsmLayer> {
  const res = await fetchImpl(OVERPASS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'PlateauEye-HQ/1.0 (3D incident view)' },
    body: `data=${encodeURIComponent(overpassQuery(bbox))}`,
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`OpenStreetMap (Overpass) answered ${res.status}`);
  return parseOverpass(await res.json());
}

// ── The scene ───────────────────────────────────────────────────────────────

export interface GroundScene {
  bbox: Bbox;
  terrain: TerrainGrid | null;
  /** The ground image (PNG) and the pass it came from. */
  image: { png: Uint8Array; scene: Scene } | null;
  osm: OsmLayer | null;
  /** What could not be fetched, or is not as good as it should be. */
  notes: string[];
}

/** Everything under the incident that does not change minute to minute. */
export async function buildGroundScene(
  cdse: CdseClient | null,
  where: { latitude: number; longitude: number },
  now: number = Date.now(),
  osm: (bbox: Bbox) => Promise<OsmLayer> = (b) => fetchOsm(b),
): Promise<GroundScene> {
  const bbox = sceneBox(where.latitude, where.longitude);
  const notes: string[] = [];

  const terrainJob = cdse
    ? cdse.terrain(bbox, TERRAIN_PX, TERRAIN_EVALSCRIPT).then(decodeTerrain)
    : Promise.reject(new Error('Copernicus is not configured (CDSE_CLIENT_ID, CDSE_CLIENT_SECRET)'));

  const imageJob = cdse
    ? cdse
        .searchScenes(bbox, new Date(now - DRAPE_LOOKBACK_DAYS * DAY).toISOString(), new Date(now).toISOString())
        .then(async (scenes) => {
          const pick = pickDrape(scenes, now);
          if (pick.note) notes.push(`Ground image: ${pick.note}.`);
          if (!pick.scene) return null;
          const day = pick.scene.datetime.slice(0, 10);
          const png = await cdse.image(bbox, IMAGE_PX, [{ from: `${day}T00:00:00Z`, to: `${day}T23:59:59Z` }], TRUE_COLOUR_EVALSCRIPT);
          return { png, scene: pick.scene };
        })
    : Promise.reject(new Error('Copernicus is not configured (CDSE_CLIENT_ID, CDSE_CLIENT_SECRET)'));

  const [terrain, image, roads] = await Promise.allSettled([terrainJob, imageJob, osm(bbox)]);

  if (terrain.status === 'rejected') notes.push(`Terrain could not be fetched, so the ground is drawn flat: ${(terrain.reason as Error).message}.`);
  if (image.status === 'rejected') notes.push(`No ground image: ${(image.reason as Error).message}.`);
  if (roads.status === 'rejected') notes.push(`Roads and buildings could not be fetched: ${(roads.reason as Error).message}.`);
  if (roads.status === 'fulfilled' && roads.value.truncated) {
    notes.push(`OpenStreetMap has more roads or buildings here than the view draws (${MAX_ROADS} roads, ${MAX_BUILDINGS} buildings).`);
  }
  if (roads.status === 'fulfilled' && roads.value.roads.length === 0 && roads.value.buildings.length === 0) {
    notes.push('OpenStreetMap has no roads or buildings mapped in this square.');
  }

  return {
    bbox,
    terrain: terrain.status === 'fulfilled' ? terrain.value : null,
    image: image.status === 'fulfilled' ? image.value : null,
    osm: roads.status === 'fulfilled' ? roads.value : null,
    notes,
  };
}
