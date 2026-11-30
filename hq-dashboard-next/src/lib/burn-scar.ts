/**
 * Burn-scar evidence from Sentinel-2: the pure half.
 *
 * Phase 2C of the intelligence layer. For an incident HQ has confirmed, the
 * server asks Copernicus for the clearest Sentinel-2 image of the place
 * before the incident and the clearest one after it, and compares them with
 * the Normalised Burn Ratio:
 *
 *     NBR  = (NIR - SWIR2) / (NIR + SWIR2)       (Sentinel-2 B8A and B12)
 *     dNBR = NBR before - NBR after
 *
 * Burned ground loses its near-infrared and gains short-wave infrared, so
 * its NBR falls and its dNBR is positive. The severity classes below are the
 * widely used ones from Key & Benson (2006, FIREMON), for 20 m imagery.
 *
 * WHAT IT IS AND IS NOT. It is evidence that ground at a place changed the
 * way burned ground changes, between two dates, with an area. It is not
 * evidence of who burned it or why: farms are burned on purpose every dry
 * season. And an image is days old, not live: Sentinel-2 passes every few
 * days, and clouds hide the ground for weeks in the wet season. Every result
 * says its two dates, and a missing clear image is said, never filled in.
 *
 * Here: the area asked about, the scene choice, the evalscripts, the area
 * arithmetic and the wording. The network calls are lib/copernicus.ts.
 */

/** Radius of the square looked at around the incident, metres. A village and its fields. */
export const AREA_RADIUS_M = 1500;
/** Sentinel-2's SWIR2 band (B12) is 20 m: the resolution the comparison is made at. */
export const PIXEL_M = 20;
/** The scene-level cloud cover above which a scene is not worth asking for. */
export const MAX_SCENE_CLOUD = 40;
/** How far back to look for a clear "before" image. */
export const BEFORE_WINDOW_DAYS = 60;
/** How long after the incident an "after" image still says something about it. */
export const AFTER_WINDOW_DAYS = 45;
/** A burned area below this is reported as none: a few stray pixels are noise. */
export const MIN_BURNED_HA = 0.5;

export type Bbox = [number, number, number, number];

/** The square, `radiusM` each way, around a point: west, south, east, north. */
export function areaAround(lat: number, lng: number, radiusM = AREA_RADIUS_M): Bbox {
  const dLat = radiusM / 111_320;
  const dLng = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
  const r = (n: number) => Math.round(n * 1e6) / 1e6;
  return [r(lng - dLng), r(lat - dLat), r(lng + dLng), r(lat + dLat)];
}

/** Pixels across the square at the comparison resolution. */
export function pixelsAcross(radiusM = AREA_RADIUS_M): number {
  return Math.round((2 * radiusM) / PIXEL_M);
}

// ── Severity ────────────────────────────────────────────────────────────────

export type Severity = 'UNBURNED' | 'LOW' | 'MODERATE_LOW' | 'MODERATE_HIGH' | 'HIGH';

/** dNBR lower bounds, Key & Benson (2006). Below 0.1: unburned (or regrowth). */
export const SEVERITY_FROM: ReadonlyArray<[Severity, number]> = [
  ['LOW', 0.1],
  ['MODERATE_LOW', 0.27],
  ['MODERATE_HIGH', 0.44],
  ['HIGH', 0.66],
];

export function severityOf(dnbr: number): Severity {
  let s: Severity = 'UNBURNED';
  for (const [name, from] of SEVERITY_FROM) if (dnbr >= from) s = name;
  return s;
}

/** Hectares per 20 m pixel. */
const HA_PER_PIXEL = (PIXEL_M * PIXEL_M) / 10_000;

export interface BurnArea {
  /** Hectares per severity class, clear pixels only. */
  byClass: Record<Severity, number>;
  /** Hectares burned at any severity. */
  burnedHa: number;
  /** Share of the square that was clear in BOTH images, 0..1. */
  clearShare: number;
}

/**
 * Areas from per-class pixel counts. `counts[i]` is the clear-pixel count of
 * class i in the order UNBURNED, LOW, MODERATE_LOW, MODERATE_HIGH, HIGH, as
 * the class evalscript numbers them (0..4); `total` is every pixel in the
 * square, clear or not.
 */
export function burnArea(counts: number[], total: number): BurnArea {
  const names: Severity[] = ['UNBURNED', 'LOW', 'MODERATE_LOW', 'MODERATE_HIGH', 'HIGH'];
  const byClass = Object.fromEntries(
    names.map((n, i) => [n, Math.round((counts[i] ?? 0) * HA_PER_PIXEL * 100) / 100]),
  ) as Record<Severity, number>;
  const clear = names.reduce((s, _, i) => s + (counts[i] ?? 0), 0);
  const burnedHa = Math.round((byClass.LOW + byClass.MODERATE_LOW + byClass.MODERATE_HIGH + byClass.HIGH) * 100) / 100;
  return { byClass, burnedHa, clearShare: total > 0 ? Math.round((clear / total) * 1000) / 1000 : 0 };
}

// ── Choosing the two images ─────────────────────────────────────────────────

export interface Scene {
  /** ISO time of the acquisition. */
  datetime: string;
  /** Scene-level cloud cover, percent. */
  cloud: number;
  id: string;
}

export interface ScenePair {
  before: Scene | null;
  after: Scene | null;
  /** Why a side is missing, in words for the card. */
  missing: string[];
}

const DAY = 86_400_000;

/**
 * The clearest image before the incident and the clearest after it.
 *
 * "Clearest" is the least cloud, and among equally clear ones the closest to
 * the incident: an image from the day before says more than one from six
 * weeks before. The incident's own day counts as "after" only from the
 * incident's time: a pass at 10:00 on the day of a 14:00 attack is "before".
 */
export function pickScenes(scenes: Scene[], incidentAt: string, now: number): ScenePair {
  const t = Date.parse(incidentAt);
  const usable = scenes.filter((s) => Number.isFinite(Date.parse(s.datetime)) && s.cloud <= MAX_SCENE_CLOUD);
  const best = (list: Scene[], closeness: (s: Scene) => number) =>
    [...list].sort((a, b) => a.cloud - b.cloud || closeness(a) - closeness(b))[0] ?? null;

  const before = best(
    usable.filter((s) => Date.parse(s.datetime) < t && Date.parse(s.datetime) >= t - BEFORE_WINDOW_DAYS * DAY),
    (s) => t - Date.parse(s.datetime),
  );
  const after = best(
    usable.filter((s) => Date.parse(s.datetime) >= t && Date.parse(s.datetime) <= Math.min(now, t + AFTER_WINDOW_DAYS * DAY)),
    (s) => Date.parse(s.datetime) - t,
  );

  const missing: string[] = [];
  if (!before) missing.push(`no clear image in the ${BEFORE_WINDOW_DAYS} days before the incident`);
  if (!after) {
    missing.push(
      now - t < AFTER_WINDOW_DAYS * DAY
        ? 'no clear image since the incident yet; Sentinel-2 passes every few days, so try again later'
        : `no clear image in the ${AFTER_WINDOW_DAYS} days after the incident`,
    );
  }
  return { before, after, missing };
}

/** The time range a scene was taken in, widened a little: the Process API matches by range. */
export function sceneRange(s: Scene): { from: string; to: string } {
  const t = Date.parse(s.datetime);
  return { from: new Date(t - 30 * 60_000).toISOString(), to: new Date(t + 30 * 60_000).toISOString() };
}

// ── The evalscripts (Sentinel Hub, version 3) ───────────────────────────────

/** The place as a person would see it: red, green, blue, brightened. */
export const TRUE_COLOUR_EVALSCRIPT = `//VERSION=3
function setup() {
  return { input: ["B04", "B03", "B02", "dataMask"], output: { bands: 4 } };
}
function evaluatePixel(s) {
  return [2.5 * s.B04, 2.5 * s.B03, 2.5 * s.B02, s.dataMask];
}`;

/**
 * Cloud, shadow, snow and no-data, from the L2A scene classification (SCL):
 * 3 cloud shadow, 8 and 9 cloud, 10 cirrus, 11 snow; 0 no data. A pixel
 * hidden in EITHER image is left out of the comparison.
 */
const CLEAR = `function clear(s) {
  return s.dataMask === 1 && [0, 3, 8, 9, 10, 11].indexOf(s.SCL) === -1;
}
function nbr(s) {
  return (s.B8A - s.B12) / (s.B8A + s.B12);
}`;

/**
 * dNBR as a picture, the two images fused: clear in both and burned →
 * coloured by severity (yellow, orange, red, dark red); clear and unburned →
 * transparent; hidden in either → grey, so a cloud is never read as "no burn".
 */
export const DNBR_PICTURE_EVALSCRIPT = `//VERSION=3
function setup() {
  return {
    input: [
      { datasource: "before", bands: ["B8A", "B12", "SCL", "dataMask"] },
      { datasource: "after", bands: ["B8A", "B12", "SCL", "dataMask"] }
    ],
    output: { bands: 4 }
  };
}
${CLEAR}
function evaluatePixel(samples) {
  var a = samples.before[0], b = samples.after[0];
  if (!a || !b || !clear(a) || !clear(b)) return [0.6, 0.6, 0.6, 0.6];
  var d = nbr(a) - nbr(b);
  if (d >= 0.66) return [0.45, 0, 0.05, 1];
  if (d >= 0.44) return [0.8, 0.1, 0.1, 1];
  if (d >= 0.27) return [0.95, 0.5, 0.1, 1];
  if (d >= 0.1) return [1, 0.85, 0.2, 1];
  return [0, 0, 0, 0];
}`;

/**
 * dNBR as numbers: one 8-bit band per pixel, the severity class 0..4
 * (UNBURNED..HIGH), or HIDDEN for a pixel hidden in either image. Asked for
 * as a PNG and counted on the server (lib/png.ts), so the area is our own
 * arithmetic on pixels we can see, not a summary we cannot check.
 */
export const HIDDEN = 255;
export const DNBR_CLASS_EVALSCRIPT = `//VERSION=3
function setup() {
  return {
    input: [
      { datasource: "before", bands: ["B8A", "B12", "SCL", "dataMask"] },
      { datasource: "after", bands: ["B8A", "B12", "SCL", "dataMask"] }
    ],
    output: { bands: 1, sampleType: "UINT8" }
  };
}
${CLEAR}
function evaluatePixel(samples) {
  var a = samples.before[0], b = samples.after[0];
  if (!a || !b || !clear(a) || !clear(b)) return [${HIDDEN}];
  var d = nbr(a) - nbr(b);
  return [d >= 0.66 ? 4 : d >= 0.44 ? 3 : d >= 0.27 ? 2 : d >= 0.1 ? 1 : 0];
}`;

/** Per-class pixel counts from the class raster; HIDDEN and anything unexpected are not counted. */
export function classCounts(pixels: Uint8Array): number[] {
  const counts = [0, 0, 0, 0, 0];
  for (const v of pixels) if (v <= 4) counts[v] += 1;
  return counts;
}

// ── The words ───────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const day = (iso: string) => {
  const d = iso.slice(0, 10);
  return `${Number(d.slice(8))} ${MONTHS.at(Number(d.slice(5, 7)) - 1)} ${d.slice(0, 4)}`;
};

/** One sentence for the evidence card. */
export function summarise(area: BurnArea, before: Scene, after: Scene): string {
  const between = `between ${day(before.datetime)} and ${day(after.datetime)}`;
  const seen = `${Math.round(area.clearShare * 100)}% of the 3 km square was clear in both images`;
  if (area.burnedHa < MIN_BURNED_HA) {
    return `No burned ground detected ${between}; ${seen}.`;
  }
  const severe = Math.round((area.byClass.MODERATE_HIGH + area.byClass.HIGH) * 10) / 10;
  return `About ${area.burnedHa} ha burned ${between}, ${severe} ha of it at moderate-high or high severity; ${seen}.`;
}
