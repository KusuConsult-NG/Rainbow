import { NextResponse } from 'next/server';
import { buildBurnEvidence, type BurnEvidence } from '@/lib/burn-scar-run';
import { HQ_ROLES } from '@/lib/command-roles';
import { cdseClient } from '@/lib/copernicus';
import { getSupabaseAdmin, requireRole } from '@/lib/supabase-server';

/**
 * Burn-scar evidence from Sentinel-2 for one incident (intelligence layer,
 * phase 2C).
 *
 *   POST { alert_id }    HQ asks for it: the clearest Sentinel-2 image of a
 *                        3 km square around the incident before it and after
 *                        it, compared with the burn index (lib/burn-scar.ts),
 *                        recorded in `burn_scar_evidence` with its pictures.
 *   GET ?alert_id=…      HQ reads what has been recorded, with short-lived
 *                        links to the pictures.
 *
 * HQ only, checked here against the same HQ roles the database uses
 * (`is_hq_desk()`), because the pictures live in a private bucket that only
 * the server can open.
 *
 * Copernicus credentials: CDSE_CLIENT_ID and CDSE_CLIENT_SECRET, an OAuth
 * client from the free Copernicus Data Space account (docs/RAILWAY.md).
 * Unset, the route says so (503) rather than pretend there are no images.
 */

export const dynamic = 'force-dynamic';

const BUCKET = 'intel-evidence';
/** A repeat request within this long returns the last result instead of asking Copernicus again. */
const REPEAT_WINDOW_MS = 10 * 60_000;
const LINK_SECONDS = 3600;

const COLUMNS =
  'id, alert_id, status, summary, error, bbox, before_scene, before_at, before_cloud, after_scene, after_at, after_cloud, burned_ha, by_class, clear_share, before_image, after_image, dnbr_image, created_at';

type Row = Record<string, unknown> & { before_image: string | null; after_image: string | null; dnbr_image: string | null };

async function withLinks(admin: ReturnType<typeof getSupabaseAdmin>, rows: Row[]) {
  const paths = rows.flatMap((r) => [r.before_image, r.after_image, r.dnbr_image]).filter((p): p is string => !!p);
  const links = new Map<string, string>();
  if (paths.length > 0) {
    const { data } = await admin.storage.from(BUCKET).createSignedUrls(paths, LINK_SECONDS);
    for (const d of data ?? []) if (d.path && d.signedUrl) links.set(d.path, d.signedUrl);
  }
  return rows.map((r) => ({
    ...r,
    images: {
      before: r.before_image ? links.get(r.before_image) ?? null : null,
      after: r.after_image ? links.get(r.after_image) ?? null : null,
      dnbr: r.dnbr_image ? links.get(r.dnbr_image) ?? null : null,
    },
  }));
}

export async function GET(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const alertId = new URL(request.url).searchParams.get('alert_id') ?? '';
  if (!alertId) return NextResponse.json({ error: 'alert_id is required' }, { status: 400 });

  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from('burn_scar_evidence')
    .select(COLUMNS)
    .eq('alert_id', alertId)
    .order('created_at', { ascending: false })
    .limit(10);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ evidence: await withLinks(admin, (data ?? []) as Row[]) });
}

export async function POST(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  let alertId = '';
  try {
    alertId = String(((await request.json()) as { alert_id?: unknown }).alert_id ?? '');
  } catch {
    return NextResponse.json({ error: 'Malformed request body' }, { status: 400 });
  }
  if (!alertId) return NextResponse.json({ error: 'alert_id is required' }, { status: 400 });

  const clientId = process.env.CDSE_CLIENT_ID ?? '';
  const clientSecret = process.env.CDSE_CLIENT_SECRET ?? '';
  if (!clientId || !clientSecret) {
    return NextResponse.json(
      { error: 'Satellite evidence is not configured: CDSE_CLIENT_ID and CDSE_CLIENT_SECRET are not set' },
      { status: 503 },
    );
  }

  const admin = getSupabaseAdmin();
  const { data: alert, error: alertError } = await admin
    .from('alerts')
    .select('id, latitude, longitude, created_at')
    .eq('id', alertId)
    .maybeSingle();
  if (alertError) return NextResponse.json({ error: alertError.message }, { status: 500 });
  if (!alert) return NextResponse.json({ error: 'No such incident' }, { status: 404 });
  const lat = Number(alert.latitude);
  const lng = Number(alert.longitude);
  // A ward-only incident has no place to look at: a ward can be 25 km across.
  if (alert.latitude == null || alert.longitude == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return NextResponse.json({ error: 'This incident has no GPS position, so there is no place to look at.' }, { status: 422 });
  }

  // A second press of the button, or a second officer, within minutes: the
  // satellite has not passed again, so the answer has not changed.
  const { data: recent } = await admin
    .from('burn_scar_evidence')
    .select(COLUMNS)
    .eq('alert_id', alertId)
    .neq('status', 'FAILED')
    .gte('created_at', new Date(Date.now() - REPEAT_WINDOW_MS).toISOString())
    .order('created_at', { ascending: false })
    .limit(1);
  if (recent && recent.length > 0) {
    return NextResponse.json({ evidence: (await withLinks(admin, recent as Row[]))[0], repeated: true });
  }

  const id = crypto.randomUUID();
  let ev: BurnEvidence;
  try {
    ev = await buildBurnEvidence(cdseClient({ clientId, clientSecret }), {
      latitude: lat,
      longitude: lng,
      incidentAt: String(alert.created_at),
    });
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).split(clientSecret).join('[CDSE_SECRET]');
    await admin.from('burn_scar_evidence').insert({
      id,
      alert_id: alertId,
      requested_by: auth.userId,
      status: 'FAILED',
      summary: 'The satellite request failed; nothing was measured.',
      error: message.slice(0, 500),
    });
    return NextResponse.json({ error: message }, { status: 502 });
  }

  const paths: Record<'before' | 'after' | 'dnbr', string | null> = { before: null, after: null, dnbr: null };
  if (ev.images) {
    for (const k of ['before', 'after', 'dnbr'] as const) {
      const path = `${alertId}/${id}/${k}.png`;
      const { error } = await admin.storage.from(BUCKET).upload(path, ev.images[k], { contentType: 'image/png', upsert: false });
      if (error) return NextResponse.json({ error: `Could not keep the ${k} picture: ${error.message}` }, { status: 500 });
      paths[k] = path;
    }
  }

  const row = {
    id,
    alert_id: alertId,
    requested_by: auth.userId,
    status: ev.status,
    summary: ev.summary,
    bbox: ev.bbox,
    before_scene: ev.before?.id ?? null,
    before_at: ev.before?.datetime ?? null,
    before_cloud: ev.before?.cloud ?? null,
    after_scene: ev.after?.id ?? null,
    after_at: ev.after?.datetime ?? null,
    after_cloud: ev.after?.cloud ?? null,
    burned_ha: ev.area?.burnedHa ?? null,
    by_class: ev.area?.byClass ?? null,
    clear_share: ev.area?.clearShare ?? null,
    before_image: paths.before,
    after_image: paths.after,
    dnbr_image: paths.dnbr,
  };
  const { data: saved, error: saveError } = await admin.from('burn_scar_evidence').insert(row).select(COLUMNS).single();
  if (saveError || !saved) {
    return NextResponse.json({ error: `Could not record the evidence: ${saveError?.message ?? 'no row'}` }, { status: 500 });
  }
  return NextResponse.json({ evidence: (await withLinks(admin, [saved as Row]))[0] });
}
