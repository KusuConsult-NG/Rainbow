/**
 * The 3D incident view's arithmetic: terrain into a mesh, places onto the
 * terrain, and the replay's order of events.
 *
 * Intelligence layer, phase 3 (the plan's seventh component). The server
 * hands the browser a terrain grid (Copernicus DEM, 30 m), a ground image
 * (Sentinel-2) and roads and buildings (OpenStreetMap) for a square around
 * the incident (lib/scene-3d.ts). The browser draws them with deck.gl and
 * puts Rainbow's own live data on top: the reports, the reporting handset's
 * route, fires seen from space and the incident's log, replayed in order.
 *
 * Kept free of deck.gl and of the browser so every number here is tested.
 */

/** West, south, east, north, in degrees. */
export type Bbox = [number, number, number, number];

/** Elevations in metres, row by row from the NORTH edge, west to east. */
export interface TerrainGrid {
  width: number;
  height: number;
  metres: number[];
}

/** What /api/intel/scene keeps for an incident: the ground, as the browser needs it. */
export interface SceneBody {
  bbox: Bbox;
  terrain: TerrainGrid | null;
  image: { dataUrl: string; scene: { id: string; datetime: string; cloud: number } } | null;
  osm: { roads: { kind: string; path: [number, number][] }[]; buildings: { ring: [number, number][] }[] } | null;
  notes: string[];
  built_at: string;
}

/** What the route answers: the ground, plus fires read fresh. */
export interface SceneAnswer extends SceneBody {
  cached: boolean;
  fires: { id: string; latitude: number; longitude: number; observed_at: string; confidence: string; daynight: string }[];
  read_at: string;
}

/** Metres per degree of latitude (and of longitude at the equator). */
const M_PER_DEG = 111_320;

/** Elevation at a point, bilinear between grid samples. Null outside the box. */
export function elevationAt(grid: TerrainGrid, bbox: Bbox, lng: number, lat: number): number | null {
  const [w, s, e, n] = bbox;
  if (lng < w || lng > e || lat < s || lat > n || grid.width < 2 || grid.height < 2) return null;
  const u = ((lng - w) / (e - w)) * (grid.width - 1);
  const v = ((n - lat) / (n - s)) * (grid.height - 1);
  const x0 = Math.min(Math.floor(u), grid.width - 2);
  const y0 = Math.min(Math.floor(v), grid.height - 2);
  const fx = u - x0;
  const fy = v - y0;
  const at = (x: number, y: number) => grid.metres[y * grid.width + x];
  const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
  const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
  return top * (1 - fy) + bottom * fy;
}

/** The lowest and highest ground in the grid. */
export function relief(grid: TerrainGrid): { low: number; high: number } {
  let low = Infinity;
  let high = -Infinity;
  for (const m of grid.metres) {
    if (m < low) low = m;
    if (m > high) high = m;
  }
  return Number.isFinite(low) ? { low, high } : { low: 0, high: 0 };
}

export interface TerrainMesh {
  /** Where the mesh is anchored: the middle of the box, at height 0. */
  anchor: [number, number];
  /** deck.gl SimpleMeshLayer mesh: metre offsets from the anchor. */
  attributes: {
    POSITION: { value: Float32Array; size: 3 };
    NORMAL: { value: Float32Array; size: 3 };
    TEXCOORD_0: { value: Float32Array; size: 2 };
  };
  indices: { value: Uint32Array; size: 1 };
  /** The height (metres above the anchor) at which to draw something at a place. */
  heightAt(lng: number, lat: number): number;
}

/**
 * The terrain as a mesh. Heights are measured from the lowest ground in the
 * box and multiplied by `exaggeration`, so a hill reads as a hill; the same
 * rule places every report, route and fire on the surface (heightAt), so
 * nothing floats or sinks whatever the exaggeration.
 */
export function terrainMesh(grid: TerrainGrid, bbox: Bbox, exaggeration = 1.5): TerrainMesh {
  const { width: W, height: H } = grid;
  if (W < 2 || H < 2 || grid.metres.length !== W * H) throw new Error('the terrain grid is incomplete');
  const [w, s, e, n] = bbox;
  const lngC = (w + e) / 2;
  const latC = (s + n) / 2;
  const mLng = M_PER_DEG * Math.cos((latC * Math.PI) / 180);
  const mLat = M_PER_DEG;
  const base = relief(grid).low;
  const z = (metres: number) => (metres - base) * exaggeration;

  const positions = new Float32Array(W * H * 3);
  const texCoords = new Float32Array(W * H * 2);
  for (let j = 0; j < H; j += 1) {
    for (let i = 0; i < W; i += 1) {
      const k = j * W + i;
      const lng = w + (i / (W - 1)) * (e - w);
      const lat = n - (j / (H - 1)) * (n - s);
      positions[k * 3] = (lng - lngC) * mLng;
      positions[k * 3 + 1] = (lat - latC) * mLat;
      positions[k * 3 + 2] = z(grid.metres[k]);
      texCoords[k * 2] = i / (W - 1);
      texCoords[k * 2 + 1] = j / (H - 1);
    }
  }

  // Normals from the neighbouring samples, so the light shows the slopes.
  const normals = new Float32Array(W * H * 3);
  const dx = ((e - w) * mLng) / (W - 1);
  const dy = ((n - s) * mLat) / (H - 1);
  for (let j = 0; j < H; j += 1) {
    for (let i = 0; i < W; i += 1) {
      const k = j * W + i;
      const left = positions[(j * W + Math.max(0, i - 1)) * 3 + 2];
      const right = positions[(j * W + Math.min(W - 1, i + 1)) * 3 + 2];
      const up = positions[(Math.max(0, j - 1) * W + i) * 3 + 2];
      const down = positions[(Math.min(H - 1, j + 1) * W + i) * 3 + 2];
      const sx = (right - left) / ((Math.min(W - 1, i + 1) - Math.max(0, i - 1)) * dx);
      // Rows run north to south, so a step down the grid is a step south (-y).
      const sy = (up - down) / ((Math.min(H - 1, j + 1) - Math.max(0, j - 1)) * dy);
      const len = Math.hypot(sx, sy, 1);
      normals[k * 3] = -sx / len;
      normals[k * 3 + 1] = -sy / len;
      normals[k * 3 + 2] = 1 / len;
    }
  }

  const indices = new Uint32Array((W - 1) * (H - 1) * 6);
  let t = 0;
  for (let j = 0; j < H - 1; j += 1) {
    for (let i = 0; i < W - 1; i += 1) {
      const a = j * W + i;
      const b = a + 1;
      const c = a + W;
      const d = c + 1;
      indices.set([a, c, b, b, c, d], t);
      t += 6;
    }
  }

  return {
    anchor: [lngC, latC],
    attributes: {
      POSITION: { value: positions, size: 3 },
      NORMAL: { value: normals, size: 3 },
      TEXCOORD_0: { value: texCoords, size: 2 },
    },
    indices: { value: indices, size: 1 },
    heightAt(lng, lat) {
      const m = elevationAt(grid, bbox, lng, lat);
      return m === null ? 0 : z(m);
    },
  };
}

/**
 * A path with a point at least every `stepM` metres, so that drawn on the
 * terrain it follows the ground: a road given as three points would
 * otherwise run straight through a hill between them and vanish under it.
 */
export function densify(path: [number, number][], stepM = 30): [number, number][] {
  if (path.length < 2) return path.slice();
  const out: [number, number][] = [path[0]];
  for (let k = 1; k < path.length; k += 1) {
    const [lng0, lat0] = path[k - 1];
    const [lng1, lat1] = path[k];
    const mLng = M_PER_DEG * Math.cos((((lat0 + lat1) / 2) * Math.PI) / 180);
    const metres = Math.hypot((lng1 - lng0) * mLng, (lat1 - lat0) * M_PER_DEG);
    const steps = Math.min(500, Math.max(1, Math.ceil(metres / stepM)));
    for (let i = 1; i <= steps; i += 1) {
      out.push([lng0 + ((lng1 - lng0) * i) / steps, lat0 + ((lat1 - lat0) * i) / steps]);
    }
  }
  return out;
}

// ── The replay ──────────────────────────────────────────────────────────────

export type ReplayKind = 'REPORT' | 'ROUTE' | 'FIRE' | 'LOG';

export interface ReplayEvent {
  at: number;
  kind: ReplayKind;
  label: string;
  /** Where it happened, when that is known. A log entry has no place. */
  lng?: number;
  lat?: number;
}

export interface ReplayInput {
  reports: { id: string; latitude?: number | null; longitude?: number | null; created_at?: string | null; channel?: string | null; category?: string | null }[];
  route: { latitude: number; longitude: number; recorded_at: string }[];
  fires: { latitude: number; longitude: number; observed_at: string; daynight: string; confidence: string }[];
  log: { timestamp: string; type: string; role?: string | null }[];
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Every event of the incident, oldest first. Anything without a valid time is left out. */
export function replayEvents(input: ReplayInput): ReplayEvent[] {
  const out: ReplayEvent[] = [];
  // Numbered in the order they were made, so "Report 1" is always the first.
  const timed = input.reports
    .map((r) => ({ r, at: Date.parse(r.created_at ?? '') }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at);
  timed.forEach(({ r, at }, i) => {
    const where = finite(r.latitude) && finite(r.longitude) && !(r.latitude === 0 && r.longitude === 0)
      ? { lat: r.latitude, lng: r.longitude }
      : {};
    const how = [r.category, r.channel].filter(Boolean).join(', ');
    out.push({ at, kind: 'REPORT', label: `Report ${i + 1}${how ? ` (${how})` : ''}${'lat' in where ? '' : ', no GPS fix'}`, ...where });
  });
  for (const p of input.route) {
    const at = Date.parse(p.recorded_at);
    if (Number.isFinite(at) && finite(p.latitude) && finite(p.longitude)) {
      out.push({ at, kind: 'ROUTE', label: 'Reporting handset position', lat: p.latitude, lng: p.longitude });
    }
  }
  for (const f of input.fires) {
    const at = Date.parse(f.observed_at);
    if (Number.isFinite(at)) {
      out.push({
        at,
        kind: 'FIRE',
        label: `Fire seen from space (${f.daynight === 'N' ? 'night' : 'day'}, ${f.confidence} confidence)`,
        lat: f.latitude,
        lng: f.longitude,
      });
    }
  }
  for (const l of input.log) {
    const at = Date.parse(l.timestamp);
    if (Number.isFinite(at)) {
      const what = l.type.replace(/_/g, ' ').toLowerCase();
      out.push({ at, kind: 'LOG', label: `${what.charAt(0).toUpperCase()}${what.slice(1)}${l.role ? ` (${l.role})` : ''}` });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind));
}

/** The replay runs from the first event to the last, or to now while the incident is open. */
export function replaySpan(events: ReplayEvent[], open: boolean, now: number): { from: number; to: number } | null {
  if (events.length === 0) return null;
  const from = events[0].at;
  const last = events[events.length - 1].at;
  const to = open ? Math.max(last, Math.min(now, from + 7 * 86_400_000)) : last;
  return { from, to: to > from ? to : from + 60_000 };
}

/** What has happened by time `t`. */
export function shownAt(events: ReplayEvent[], t: number): ReplayEvent[] {
  return events.filter((e) => e.at <= t);
}

/** "2 d 4 h", "3 h 10 min", "12 min": how old something is. */
export function ageText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
