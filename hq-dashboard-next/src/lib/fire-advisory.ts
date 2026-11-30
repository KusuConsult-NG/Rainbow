/**
 * When a night fire is worth an advisory to HQ.
 *
 * Phase 2B of the intelligence layer. Most fires seen from space in Plateau
 * are farm burning, and most of that happens in the dry season, by day. A
 * fire is worth HQ's attention when it does not fit the ward's own history:
 * at NIGHT, in a ward and at a time of year where night fires are rare, or in
 * numbers far beyond the ward's busiest year. That history is the seasonal
 * baseline (lib/fire-baseline.ts), built once from the FIRMS archive.
 *
 * An advisory is not an alarm and not a finding. It says "this ward burned
 * tonight in a way it has not before; someone should look", with the evidence
 * beside it, and HQ reviews every one (acknowledge or dismiss).
 *
 * ## The rules
 *
 * Counted per ward and per NIGHT, in fire cell-days, the baseline's unit:
 * night passes only, nominal or high confidence, one ~440 m cell once
 * however many satellites saw it. A night runs from noon to noon in Nigerian
 * time (UTC+1), so the passes around 01:00 and 03:00 fall in the same night.
 *
 * The ward's history for that time of year is its night counts in the same
 * week of the year and the week either side (weekHistory, spread 1), one
 * count per baseline year. Then:
 *
 *  - RARE: the ward had night fires in those weeks in at most
 *    RARE_MAX_YEARS of the baseline years. Any night fire there now is
 *    unusual.
 *  - SURGE: at least SURGE_MIN_CELLS cells tonight, and at least
 *    SURGE_FACTOR times the ward's busiest year's average night for those
 *    weeks. The ward burns at this season, but not like this.
 *
 * Neither holds: no advisory. Day fires never raise one.
 *
 * Without a baseline nothing is raised at all: with no history there is no
 * "unusual", and a rule that guessed would bury HQ in farm fires.
 */

import { cellOf, weekHistory, weekOfYear, type FireBaseline, type ScopeCounts } from './fire-baseline';
import { geoKey } from './geo-key';

export const RARE_MAX_YEARS = 1;
export const SURGE_MIN_CELLS = 3;
export const SURGE_FACTOR = 3;
/** Weeks either side of the night's own week that count as "this time of year". */
export const SEASON_SPREAD_WEEKS = 1;
/** Nights in that window, for turning a window's count into a nightly average. */
const NIGHTS_IN_WINDOW = 7 * (2 * SEASON_SPREAD_WEEKS + 1);
/** Nigeria is UTC+1, and a night is noon to noon there. */
const NIGHT_SHIFT_MS = (1 - 12) * 3_600_000;

export type AdvisoryRule = 'RARE' | 'SURGE';

export interface NightFire {
  latitude: number;
  longitude: number;
  observed_at: string;
  confidence: string;
  daynight: string;
  geo_lga: string | null;
  geo_ward: string | null;
}

export interface FireAdvisory {
  kind: 'UNUSUAL_NIGHT_FIRE';
  rule: AdvisoryRule;
  geo_lga: string;
  geo_ward: string;
  /** The evening the night began, YYYY-MM-DD, Nigerian time. */
  night_of: string;
  /** Fire cell-days tonight. */
  fire_cells: number;
  first_seen_at: string;
  last_seen_at: string;
  /** Where to look: the middle of tonight's fires in the ward. */
  latitude: number;
  longitude: number;
  /** One sentence for the advisory card. */
  headline: string;
  evidence: {
    years: number[];
    /** Night cell-days in the same weeks, one per baseline year. */
    history: number[];
    years_with_night_fire: number;
    busiest_year_nightly_avg: number;
    week_of_year: number;
  };
}

/** The night a detection belongs to: the Nigerian evening it began. */
export function nightOf(observedAt: string): string {
  return new Date(Date.parse(observedAt) + NIGHT_SHIFT_MS).toISOString().slice(0, 10);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (d: string) => `${Number(d.slice(8))} ${MONTHS.at(Number(d.slice(5, 7)) - 1)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The baseline's ward counts, found by geoKey so spelling differences do not hide a ward. */
function wardIndex(b: FireBaseline): Map<string, ScopeCounts> {
  const index = new Map<string, ScopeCounts>();
  for (const [key, counts] of Object.entries(b.wards)) {
    const [lga, ward] = key.split('|');
    index.set(`${geoKey(lga)}|${geoKey(ward ?? '')}`, counts);
  }
  return index;
}

/** The advisories these detections raise against this baseline. */
export function fireAdvisories(fires: NightFire[], baseline: FireBaseline | null): FireAdvisory[] {
  if (!baseline || baseline.years.length === 0) return [];
  const index = wardIndex(baseline);
  const years = baseline.years.length;

  // ward + night -> the cells seen, and the detections behind them
  const groups = new Map<string, { lga: string; ward: string; night: string; cells: Set<string>; rows: NightFire[] }>();
  for (const f of fires) {
    if (f.daynight !== 'N' || (f.confidence !== 'nominal' && f.confidence !== 'high')) continue;
    if (!f.geo_lga || !f.geo_ward) continue;
    const night = nightOf(f.observed_at);
    const k = `${geoKey(f.geo_lga)}|${geoKey(f.geo_ward)}|${night}`;
    let g = groups.get(k);
    if (!g) {
      g = { lga: f.geo_lga, ward: f.geo_ward, night, cells: new Set(), rows: [] };
      groups.set(k, g);
    }
    // A cell once per night, whichever pass and satellite saw it.
    g.cells.add(cellOf(f.latitude, f.longitude));
    g.rows.push(f);
  }

  const out: FireAdvisory[] = [];
  for (const g of groups.values()) {
    const week = weekOfYear(g.night);
    const history = weekHistory(
      index.get(`${geoKey(g.lga)}|${geoKey(g.ward)}`),
      'N',
      week,
      years,
      SEASON_SPREAD_WEEKS,
    );
    const withFire = history.filter((n) => n > 0).length;
    const busiest = Math.max(0, ...history) / NIGHTS_IN_WINDOW;
    const cells = g.cells.size;

    let rule: AdvisoryRule | null = null;
    if (withFire <= RARE_MAX_YEARS) rule = 'RARE';
    else if (cells >= SURGE_MIN_CELLS && cells >= SURGE_FACTOR * busiest) rule = 'SURGE';
    if (!rule) continue;

    const times = g.rows.map((r) => r.observed_at).sort();
    const lat = g.rows.reduce((s, r) => s + r.latitude, 0) / g.rows.length;
    const lng = g.rows.reduce((s, r) => s + r.longitude, 0) / g.rows.length;
    const span = `${baseline.years[0]}–${baseline.years[years - 1]}`;
    const why =
      rule === 'RARE'
        ? withFire === 0
          ? `In ${span} this ward had no night fires at this time of year.`
          : `In ${span} this ward had night fires at this time of year in only 1 of ${years} years.`
        : `That is ${Math.round(cells / Math.max(busiest, 1 / NIGHTS_IN_WINDOW))} times its busiest year's average night at this time of year (${span}).`;

    out.push({
      kind: 'UNUSUAL_NIGHT_FIRE',
      rule,
      geo_lga: g.lga,
      geo_ward: g.ward,
      night_of: g.night,
      fire_cells: cells,
      first_seen_at: times[0],
      last_seen_at: times[times.length - 1],
      latitude: Math.round(lat * 1e5) / 1e5,
      longitude: Math.round(lng * 1e5) / 1e5,
      headline: `${plural(cells, 'night fire cell')} in ${g.ward} (${g.lga}) on the night of ${day(g.night)}. ${why}`,
      evidence: {
        years: baseline.years,
        history,
        years_with_night_fire: withFire,
        busiest_year_nightly_avg: Math.round(busiest * 100) / 100,
        week_of_year: week,
      },
    });
  }
  // The most fire first.
  return out.sort((a, b) => b.fire_cells - a.fire_cells);
}
