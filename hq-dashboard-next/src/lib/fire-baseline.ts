/**
 * The seasonal fire baseline: how many fires each ward normally sees, week by
 * week, by day and by night, from years of satellite history.
 *
 * Phase 2B of the intelligence layer. A fire seen from space means little on
 * its own in Plateau: from November to March most of the state burns, farm by
 * farm, and a map of raw detections is a map of the dry season. What can mean
 * something is a fire where and when fires do NOT normally happen: at night,
 * in a ward that in seven years has seen none in that week. That comparison
 * needs this baseline, built once from the FIRMS archive by
 * scripts/build-fire-baseline.ts and read by the advisory rules.
 *
 * ## What is counted
 *
 * A FIRE CELL-DAY: one ~440 m grid cell (BASELINE_CELL_DEG) with at least one
 * nominal- or high-confidence detection on one UTC day, by day or by night.
 * Not raw detections, because:
 *  - one fire is often several adjacent pixels, and a big one dozens: counting
 *    pixels would let one large burn outweigh ten separate ones;
 *  - two satellites passing the same night see the same fire twice: a cell-day
 *    is counted once however many satellites saw it.
 * Low-confidence detections are left out, as they are by the corroboration
 * rule (lib/fire-corroboration.ts), so the baseline and the live comparison
 * count the same thing.
 *
 * ## What is stored
 *
 * The counts themselves, not a statistic of them: per ward (and per LGA), per
 * week of the year (0..51), per day/night, per year. Sparse: only non-zero
 * entries, as [week, yearIndex, count]. Keeping the counts means the advisory
 * rule (a percentile, a "years with any" threshold, a mean) can be tuned
 * without downloading seven years of archive again.
 */

/** Grid cell size in degrees: about 440 m, near one VIIRS I-band pixel (375 m). */
export const BASELINE_CELL_DEG = 0.004;
/** Weeks in the baseline year; days 358..366 all fall in the last one. */
export const BASELINE_WEEKS = 52;
/** The confidences counted, as in the corroboration rule. */
export const BASELINE_CONFIDENCE = ['nominal', 'high'] as const;

export type DayNight = 'D' | 'N';

/** [week 0..51, index into `years`, fire cell-days]. */
export type SparseCount = [number, number, number];

export interface ScopeCounts {
  D: SparseCount[];
  N: SparseCount[];
}

export interface FireBaseline {
  version: 1;
  generated_at: string;
  method: {
    unit: string;
    cell_deg: number;
    confidence: readonly string[];
    week: string;
    sources: string[];
  };
  /** The years counted. Only whole years, so every week has the same number of samples. */
  years: number[];
  /** Per year, the sources that returned data for it. A year a satellite was missing reads lower. */
  coverage: Record<string, string[]>;
  totals: {
    detections: number;
    low_confidence: number;
    outside_years: number;
    outside_plateau: number;
    cell_days: number;
  };
  /** Keyed `LGA|WARD`, as the ward file writes them. */
  wards: Record<string, ScopeCounts>;
  /** Keyed by LGA. */
  lgas: Record<string, ScopeCounts>;
}

export interface BaselineDetection {
  latitude: number;
  longitude: number;
  /** ISO 8601, UTC. */
  observed_at: string;
  confidence: string;
  daynight: DayNight;
}

export type Place = (lat: number, lng: number) => { lga: string; ward: string | null } | null;

/** The week of the year, 0..51, of a UTC date ("2024-03-01" or a full ISO time). */
export function weekOfYear(iso: string): number {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`not a date: ${iso}`);
  const dayOfYear = Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000);
  return Math.min(BASELINE_WEEKS - 1, Math.floor(dayOfYear / 7));
}

/** The grid cell a point is in. */
export function cellOf(lat: number, lng: number): string {
  return `${Math.floor(lat / BASELINE_CELL_DEG)}:${Math.floor(lng / BASELINE_CELL_DEG)}`;
}

export interface BuildInput {
  detections: Iterable<BaselineDetection>;
  years: number[];
  sources: string[];
  coverage: Record<string, string[]>;
  place: Place;
  generatedAt: string;
}

/** The baseline from these detections. */
export function buildBaseline(input: BuildInput): FireBaseline {
  const years = [...input.years].sort((a, b) => a - b);
  const yearIndex = new Map(years.map((y, i) => [y, i]));
  const conf = new Set<string>(BASELINE_CONFIDENCE);

  const totals = { detections: 0, low_confidence: 0, outside_years: 0, outside_plateau: 0, cell_days: 0 };
  // One entry per cell-day: where it is, so it is placed once.
  const seen = new Set<string>();
  // scope key -> D/N -> "week:yearIndex" -> count
  const wardCounts = new Map<string, Record<DayNight, Map<string, number>>>();
  const lgaCounts = new Map<string, Record<DayNight, Map<string, number>>>();
  const bump = (m: typeof wardCounts, key: string, dn: DayNight, slot: string) => {
    let s = m.get(key);
    if (!s) {
      s = { D: new Map(), N: new Map() };
      m.set(key, s);
    }
    s[dn].set(slot, (s[dn].get(slot) ?? 0) + 1);
  };

  for (const d of input.detections) {
    totals.detections++;
    if (!conf.has(d.confidence)) {
      totals.low_confidence++;
      continue;
    }
    const date = d.observed_at.slice(0, 10);
    const yi = yearIndex.get(Number(date.slice(0, 4)));
    if (yi === undefined) {
      totals.outside_years++;
      continue;
    }
    const cellDay = `${date}|${d.daynight}|${cellOf(d.latitude, d.longitude)}`;
    if (seen.has(cellDay)) continue;
    const where = input.place(d.latitude, d.longitude);
    if (!where) {
      totals.outside_plateau++;
      continue;
    }
    seen.add(cellDay);
    totals.cell_days++;
    const slot = `${weekOfYear(date)}:${yi}`;
    bump(lgaCounts, where.lga, d.daynight, slot);
    if (where.ward) bump(wardCounts, `${where.lga}|${where.ward}`, d.daynight, slot);
  }

  const sparse = (m: Map<string, number>): SparseCount[] =>
    [...m.entries()]
      .map(([slot, n]) => {
        const [w, y] = slot.split(':').map(Number);
        return [w, y, n] as SparseCount;
      })
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const finish = (m: typeof wardCounts) =>
    Object.fromEntries(
      [...m.keys()].sort().map((k) => [k, { D: sparse(m.get(k)!.D), N: sparse(m.get(k)!.N) }]),
    );

  return {
    version: 1,
    generated_at: input.generatedAt,
    method: {
      unit: 'fire cell-days: a grid cell with at least one detection on one UTC day, by day or night, counted once however many satellites saw it',
      cell_deg: BASELINE_CELL_DEG,
      confidence: BASELINE_CONFIDENCE,
      week: 'floor((day_of_year - 1) / 7), capped at 51, so the last 8 or 9 days of a year share week 51',
      sources: input.sources,
    },
    years,
    coverage: input.coverage,
    totals,
    wards: finish(wardCounts),
    lgas: finish(lgaCounts),
  };
}

/**
 * The counts for one week, one per baseline year (zeros included), widened by
 * `spread` weeks either side: a fire season does not keep to calendar weeks,
 * and one week of seven years is too few samples to call anything unusual.
 */
export function weekHistory(
  counts: ScopeCounts | undefined,
  dn: DayNight,
  week: number,
  years: number,
  spread = 1,
): number[] {
  const out = new Array<number>(years).fill(0);
  if (!counts) return out;
  const near = (w: number) => {
    const d = Math.abs(w - week);
    return Math.min(d, BASELINE_WEEKS - d) <= spread;
  };
  for (const [w, y, n] of counts[dn]) if (y < years && near(w)) out[y] += n;
  return out;
}
