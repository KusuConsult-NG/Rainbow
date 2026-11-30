/**
 * The advisory step that runs after each fire fetch: read the last nights'
 * fires, apply the rules (lib/fire-advisory.ts), and write what they raise to
 * `intel_advisories` for HQ.
 *
 * Every run is a row in `intel_ingest_runs` under the feed FIRE_ADVISORIES,
 * as the fetch's are under FIRMS, so the console can say whether the
 * advisories are current, and say why not. With no baseline the run is
 * recorded as failed with that reason, and nothing is raised.
 *
 * Re-running is safe. One advisory per ward per night (a unique constraint);
 * a later pass the same night updates its count, times and evidence, and
 * leaves HQ's review alone, because the review columns are not written here.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { fireAdvisories, type NightFire } from './fire-advisory';
import type { BaselineLoad } from './fire-baseline-store';

export const ADVISORY_FEED = 'FIRE_ADVISORIES';
/** How far back to look: the last night in full, whenever in the day this runs. */
export const ADVISORY_LOOKBACK_H = 36;
const READ_LIMIT = 5000;

export interface AdvisoryRun {
  ok: boolean;
  raised: number;
  added: number;
  problem: string | null;
}

export async function raiseFireAdvisories(
  supabase: SupabaseClient,
  load: BaselineLoad,
  now: number = Date.now(),
): Promise<AdvisoryRun> {
  const record = (ok: boolean, seen: number, added: number, error: string | null) =>
    supabase.from('intel_ingest_runs').insert({ feed: ADVISORY_FEED, ok, seen, added, error });
  const fail = async (problem: string): Promise<AdvisoryRun> => {
    await record(false, 0, 0, problem);
    return { ok: false, raised: 0, added: 0, problem };
  };

  if (!load.baseline) return fail(load.problem ?? 'no fire baseline');

  const since = new Date(now - ADVISORY_LOOKBACK_H * 3_600_000).toISOString();
  const { data: fires, error: readError } = await supabase
    .from('fire_detections')
    .select('latitude,longitude,observed_at,confidence,daynight,geo_lga,geo_ward')
    .eq('daynight', 'N')
    .gte('observed_at', since)
    .limit(READ_LIMIT);
  if (readError) return fail(`could not read fires: ${readError.message}`);
  if ((fires?.length ?? 0) >= READ_LIMIT) {
    // A cut-off read would undercount a night and could hide a surge.
    return fail(`more than ${READ_LIMIT} night detections in ${ADVISORY_LOOKBACK_H} h; not judged on a partial read`);
  }

  const advisories = fireAdvisories((fires ?? []) as NightFire[], load.baseline);
  if (advisories.length === 0) {
    await record(true, 0, 0, null);
    return { ok: true, raised: 0, added: 0, problem: null };
  }

  const nights = [...new Set(advisories.map((a) => a.night_of))];
  const { data: before, error: existingError } = await supabase
    .from('intel_advisories')
    .select('kind,geo_lga,geo_ward,night_of')
    .in('night_of', nights);
  if (existingError) return fail(`could not read advisories: ${existingError.message}`);
  const key = (a: { kind: string; geo_lga: string; geo_ward: string; night_of: string }) =>
    `${a.kind}|${a.geo_lga}|${a.geo_ward}|${a.night_of}`;
  const known = new Set((before ?? []).map(key));

  const stamp = new Date(now).toISOString();
  const { error: writeError } = await supabase.from('intel_advisories').upsert(
    // Never status or the review columns: a rerun must not undo HQ's review.
    advisories.map((a) => ({ ...a, updated_at: stamp })),
    { onConflict: 'kind,geo_lga,geo_ward,night_of' },
  );
  if (writeError) return fail(`could not write advisories: ${writeError.message}`);

  const added = advisories.filter((a) => !known.has(key(a))).length;
  await record(true, advisories.length, added, null);
  return { ok: true, raised: advisories.length, added, problem: null };
}
