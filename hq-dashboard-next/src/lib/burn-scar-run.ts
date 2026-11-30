/**
 * One piece of burn-scar evidence for one incident: find the two clearest
 * Sentinel-2 images either side of it, fetch the pictures and the
 * per-pixel severity classes, count the burned area, and say what it shows.
 *
 * The network is the CdseClient (lib/copernicus.ts); everything here is
 * order and arithmetic, so it is tested with a stand-in client.
 */

import {
  AFTER_WINDOW_DAYS,
  areaAround,
  BEFORE_WINDOW_DAYS,
  burnArea,
  classCounts,
  DNBR_CLASS_EVALSCRIPT,
  DNBR_PICTURE_EVALSCRIPT,
  pickScenes,
  pixelsAcross,
  sceneRange,
  summarise,
  TRUE_COLOUR_EVALSCRIPT,
  type Bbox,
  type BurnArea,
  type Scene,
} from './burn-scar';
import type { CdseClient } from './copernicus';
import { readPngChannel } from './png';

/** Below this share of the square clear in both images, the comparison says too little to report an area. */
export const MIN_CLEAR_SHARE = 0.25;
/** The pictures are drawn at 10 m, the true-colour bands' own resolution: 300 px across 3 km. */
const PICTURE_PX = 300;
const DAY = 86_400_000;

export type EvidenceStatus = 'DONE' | 'NO_CLEAR_IMAGE' | 'TOO_CLOUDY';

export interface BurnEvidence {
  status: EvidenceStatus;
  bbox: Bbox;
  before: Scene | null;
  after: Scene | null;
  area: BurnArea | null;
  /** One or two sentences for the card, dates included. */
  summary: string;
  images: { before: Uint8Array; after: Uint8Array; dnbr: Uint8Array } | null;
}

export async function buildBurnEvidence(
  client: CdseClient,
  where: { latitude: number; longitude: number; incidentAt: string },
  now: number = Date.now(),
): Promise<BurnEvidence> {
  const bbox = areaAround(where.latitude, where.longitude);
  const t = Date.parse(where.incidentAt);
  if (!Number.isFinite(t)) throw new Error('the incident has no valid time');

  const scenes = await client.searchScenes(
    bbox,
    new Date(t - BEFORE_WINDOW_DAYS * DAY).toISOString(),
    new Date(Math.min(now, t + AFTER_WINDOW_DAYS * DAY)).toISOString(),
  );
  const pair = pickScenes(scenes, where.incidentAt, now);
  if (!pair.before || !pair.after) {
    return {
      status: 'NO_CLEAR_IMAGE',
      bbox,
      before: pair.before,
      after: pair.after,
      area: null,
      summary: `No evidence yet: ${pair.missing.join('; ')}.`,
      images: null,
    };
  }

  const before = { id: 'before', ...sceneRange(pair.before) };
  const after = { id: 'after', ...sceneRange(pair.after) };
  const [beforePng, afterPng, dnbrPng, classPng] = await Promise.all([
    client.image(bbox, PICTURE_PX, [{ from: before.from, to: before.to }], TRUE_COLOUR_EVALSCRIPT),
    client.image(bbox, PICTURE_PX, [{ from: after.from, to: after.to }], TRUE_COLOUR_EVALSCRIPT),
    client.image(bbox, PICTURE_PX, [before, after], DNBR_PICTURE_EVALSCRIPT),
    client.image(bbox, pixelsAcross(), [before, after], DNBR_CLASS_EVALSCRIPT),
  ]);

  const raster = readPngChannel(classPng);
  const area = burnArea(classCounts(raster.values), raster.width * raster.height);
  const images = { before: beforePng, after: afterPng, dnbr: dnbrPng };

  if (area.clearShare < MIN_CLEAR_SHARE) {
    return {
      status: 'TOO_CLOUDY',
      bbox,
      before: pair.before,
      after: pair.after,
      area,
      summary:
        `Only ${Math.round(area.clearShare * 100)}% of the square was clear in both images ` +
        'despite a clear scene overall, too little to report an area. The pictures are kept; try again after the next pass.',
      images,
    };
  }
  return { status: 'DONE', bbox, before: pair.before, after: pair.after, area, summary: summarise(area, pair.before, pair.after), images };
}
