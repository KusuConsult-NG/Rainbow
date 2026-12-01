import { NextResponse } from 'next/server';
import { intelRefusal } from '@/lib/intel-auth';
import { getSupabaseAdmin } from '@/lib/supabase-server';
import { quietWards, USUAL_WINDOWS, WINDOW_MS, type CheckInCount } from '@/lib/ward-silence';

/**
 * Looks for wards gone quiet, and raises an advisory to HQ for each
 * (intelligence layer, phase 3; lib/ward-silence.ts).
 *
 * Every 15 minutes, from a Railway cron service, with the same shared secret
 * as the fire fetch:
 *
 *     curl -fsS -X POST https://<host>/api/intel/silence \
 *       -H "x-intel-secret: $INTEL_INGEST_SECRET"
 *
 * It reads only per-ward counts (`ward_check_ins`): no person, no position.
 * One advisory per ward per day; a later run the same day updates its
 * evidence and never HQ's review. Every run is a row in `intel_ingest_runs`
 * under the feed WARD_CHECK_INS, so the console can say whether the check is
 * running, and a run that finds no counts at all says so: an empty table is
 * phones that have not been set up, not a state where every ward is quiet.
 */

export const dynamic = 'force-dynamic';

const SILENCE_FEED = 'WARD_CHECK_INS';

export async function POST(request: Request) {
  const refused = intelRefusal(request);
  if (refused) return NextResponse.json({ error: refused.error }, { status: refused.status });

  const supabase = getSupabaseAdmin();
  const now = Date.now();
  const record = (ok: boolean, seen: number, added: number, error: string | null) =>
    supabase.from('intel_ingest_runs').insert({ feed: SILENCE_FEED, ok, seen, added, error });

  const since = new Date(now - (USUAL_WINDOWS + 3) * WINDOW_MS).toISOString();
  const { data, error } = await supabase
    .from('ward_check_ins')
    .select('bucket, lga_key, ward_key, geo_lga, geo_ward, phones')
    .gte('bucket', since)
    .limit(20_000);
  if (error) {
    await record(false, 0, 0, `could not read check-ins: ${error.message}`);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  const rows = (data ?? []) as CheckInCount[];
  if (rows.length === 0) {
    const problem = 'no check-ins in the last 2 hours: is the app sending them, and is migration 50 applied?';
    await record(false, 0, 0, problem);
    return NextResponse.json({ ok: false, problem });
  }

  const advisories = quietWards(rows, now);
  if (advisories.length > 0) {
    const { error: writeError } = await supabase
      .from('intel_advisories')
      // Never status or the review columns: a rerun must not undo HQ's review.
      .upsert(advisories.map((a) => ({ ...a, updated_at: new Date(now).toISOString() })), {
        onConflict: 'kind,geo_lga,geo_ward,night_of',
      });
    if (writeError) {
      await record(false, advisories.length, 0, `could not write advisories: ${writeError.message}`);
      return NextResponse.json({ error: writeError.message }, { status: 500 });
    }
  }
  const wards = new Set(rows.map((r) => `${r.lga_key}|${r.ward_key}`)).size;
  await record(true, wards, advisories.length, null);
  return NextResponse.json({ ok: true, wards, raised: advisories.length });
}
