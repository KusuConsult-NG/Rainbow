/**
 * When a ward has gone quiet: the "silence as a signal" rule.
 *
 * Phase 3 of the intelligence layer. Attackers often cut or overwhelm the
 * network, and people flee. Rainbow phones check in every 15 minutes, counted
 * per registered ward and never by position (migration 20261201000000). A
 * ward whose phones stop checking in, while the wards around it carry on as
 * normal, is worth HQ's attention.
 *
 * ## The rule
 *
 * On the latest COMPLETE 15-minute window:
 *
 *  - the ward's usual: its average count over the USUAL_WINDOWS windows
 *    before it (90 minutes). At least MIN_USUAL phones, so a ward of three
 *    phones going to one is not a signal;
 *  - the ward dropped to at most (1 - DROP) of its usual;
 *  - its neighbours (other wards with a centroid within NEIGHBOUR_KM) did
 *    NOT: at least MIN_NEIGHBOURS of them have a usual of their own, and
 *    their median count is at least NEIGHBOURS_NORMAL of their usual.
 *
 * The neighbours are what tell an attack from the night: phones sleep, and
 * a whole region dips together; a mast fault takes out an area, not one
 * ward, more often than not. Not always, and the advisory says so: a ward
 * with too few neighbours on record raises nothing, because there is nothing
 * to compare it with.
 *
 * The 15-minute window the phones are in now is never judged: it is still
 * filling, and a window that is only five minutes old always looks quiet.
 */

import { distanceKm } from './fire-corroboration';
import { geoKey } from './geo-key';
import { wardCentroids, type WardCentroid } from './ward_centroids';

export const WINDOW_MS = 15 * 60_000;
export const USUAL_WINDOWS = 6;
export const MIN_USUAL = 10;
export const DROP = 0.6;
export const NEIGHBOUR_KM = 15;
export const MIN_NEIGHBOURS = 2;
export const NEIGHBOURS_NORMAL = 0.75;

/** A `ward_check_ins` row. */
export interface CheckInCount {
  bucket: string;
  lga_key: string;
  ward_key: string;
  geo_lga: string;
  geo_ward: string;
  phones: number;
}

export interface SilenceAdvisory {
  kind: 'WARD_SILENCE';
  rule: 'SILENCE';
  geo_lga: string;
  geo_ward: string;
  /** The Nigerian date of the quiet window. */
  night_of: string;
  fire_cells: null;
  first_seen_at: string;
  last_seen_at: string;
  latitude: number;
  longitude: number;
  headline: string;
  evidence: {
    window_start: string;
    phones_now: number;
    usual: number;
    history: number[];
    neighbours: { ward: string; lga: string; now: number; usual: number }[];
  };
}

const NIGERIA_MS = 3_600_000;

/** The start of the window `t` falls in. */
export function windowOf(t: number): number {
  return Math.floor(t / WINDOW_MS) * WINDOW_MS;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const keyOf = (lga: string, ward: string) => `${geoKey(lga)}|${geoKey(ward)}`;
const CENTROIDS = new Map(wardCentroids.map((w) => [keyOf(w.lga, w.ward), w]));

/** The quiet wards in these counts, judged at `now`. */
export function quietWards(rows: CheckInCount[], now: number): SilenceAdvisory[] {
  const latest = windowOf(now) - WINDOW_MS; // the last COMPLETE window
  const windows = Array.from({ length: USUAL_WINDOWS }, (_, i) => latest - (USUAL_WINDOWS - i) * WINDOW_MS);

  // ward -> window start -> phones, and the ward's names
  const byWard = new Map<string, { lga: string; ward: string; at: Map<number, number> }>();
  for (const r of rows) {
    const k = `${r.lga_key}|${r.ward_key}`;
    let w = byWard.get(k);
    if (!w) {
      w = { lga: r.geo_lga, ward: r.geo_ward, at: new Map() };
      byWard.set(k, w);
    }
    const t = Date.parse(r.bucket);
    w.at.set(t, (w.at.get(t) ?? 0) + r.phones);
  }

  // Each ward's usual and now, and where it is.
  const stats = [...byWard.entries()].map(([k, w]) => {
    const history = windows.map((t) => w.at.get(t) ?? 0);
    const usual = history.reduce((s, n) => s + n, 0) / USUAL_WINDOWS;
    const centroid: WardCentroid | undefined = CENTROIDS.get(keyOf(w.lga, w.ward));
    return { k, lga: w.lga, ward: w.ward, history, usual, now: w.at.get(latest) ?? 0, centroid };
  });

  const out: SilenceAdvisory[] = [];
  for (const s of stats) {
    if (!s.centroid || s.usual < MIN_USUAL) continue;
    if (s.now > s.usual * (1 - DROP)) continue;

    const neighbours = stats.filter(
      (o) =>
        o.k !== s.k &&
        o.centroid &&
        o.usual >= MIN_USUAL / 2 &&
        distanceKm(s.centroid!.lat, s.centroid!.lng, o.centroid.lat, o.centroid.lng) <= NEIGHBOUR_KM,
    );
    if (neighbours.length < MIN_NEIGHBOURS) continue;
    const neighbourShare = median(neighbours.map((o) => o.now / o.usual));
    if (neighbourShare < NEIGHBOURS_NORMAL) continue;

    const usual = Math.round(s.usual);
    const at = new Date(latest + NIGERIA_MS).toISOString();
    const local = at.slice(11, 16);
    out.push({
      kind: 'WARD_SILENCE',
      rule: 'SILENCE',
      geo_lga: s.lga,
      geo_ward: s.ward,
      night_of: at.slice(0, 10),
      fire_cells: null,
      first_seen_at: new Date(latest).toISOString(),
      last_seen_at: new Date(latest + WINDOW_MS).toISOString(),
      latitude: s.centroid.lat,
      longitude: s.centroid.lng,
      headline:
        `${s.now} of the usual ${usual} phones in ${s.ward} (${s.lga}) checked in at ${local} WAT. ` +
        `The ${neighbours.length} wards around it stayed at ${Math.round(neighbourShare * 100)}% of usual. ` +
        'A mast or power fault can look the same: check before acting.',
      evidence: {
        window_start: new Date(latest).toISOString(),
        phones_now: s.now,
        usual,
        history: s.history,
        neighbours: neighbours.map((o) => ({ ward: o.ward, lga: o.lga, now: o.now, usual: Math.round(o.usual) })),
      },
    });
  }
  // The deepest silence first.
  return out.sort((a, b) => a.evidence.phones_now / a.evidence.usual - b.evidence.phones_now / b.evidence.usual);
}
