import { NextResponse } from 'next/server';

import { HQ_ROLES } from '@/lib/command-roles';
import { cdseClient } from '@/lib/copernicus';
import { buildGroundScene, sceneBox } from '@/lib/scene-3d';
import type { SceneBody } from '@/lib/scene-mesh';
import { getSupabaseAdmin, requireRole } from '@/lib/supabase-server';

/**
 * The 3D incident view's ground and fires (intelligence layer, phase 3).
 *
 *   GET ?alert_id=…   the square around the incident: terrain, the latest
 *                     clear Sentinel-2 image (with its capture date), roads
 *                     and buildings from OpenStreetMap, and the fires seen
 *                     from space in it around the incident's time.
 *
 * HQ only, like the burn evidence: it spends the Copernicus account's quota.
 * The ground changes slowly, so a complete one is kept a day in the private
 * `intel-evidence` bucket and served from there; the fires are read fresh
 * every time. The reports, the handset's route and the log come from the
 * console, which already holds them for the open incident.
 *
 * Copernicus unset: the view still draws, flat, with roads, buildings and
 * the replay, and says why the ground is flat.
 */

export const dynamic = 'force-dynamic';

const BUCKET = 'intel-evidence';
const KEEP_MS = 24 * 3_600_000;
/** Fires this long before the incident can belong to it (as in fire-corroboration.ts), and up to this long after. */
const FIRES_BEFORE_MS = 12 * 3_600_000;
const FIRES_AFTER_MS = 72 * 3_600_000;


function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export async function GET(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const alertId = new URL(request.url).searchParams.get('alert_id') ?? '';
  if (!alertId) return NextResponse.json({ error: 'alert_id is required' }, { status: 400 });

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
  if (alert.latitude == null || alert.longitude == null || !Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    return NextResponse.json({ error: 'This incident has no GPS position, so there is no ground to draw.' }, { status: 422 });
  }

  const now = Date.now();
  const path = `scene/${alertId}.json`;
  let scene: SceneBody | null = null;
  let cached = false;
  const { data: kept } = await admin.storage.from(BUCKET).download(path);
  if (kept) {
    try {
      const body = JSON.parse(await kept.text()) as SceneBody;
      if (now - Date.parse(body.built_at) < KEEP_MS) {
        scene = body;
        cached = true;
      }
    } catch {
      // A damaged copy is rebuilt.
    }
  }

  if (!scene) {
    const clientId = process.env.CDSE_CLIENT_ID ?? '';
    const clientSecret = process.env.CDSE_CLIENT_SECRET ?? '';
    const cdse = clientId && clientSecret ? cdseClient({ clientId, clientSecret }) : null;
    const ground = await buildGroundScene(cdse, { latitude: lat, longitude: lng }, now);
    scene = {
      bbox: ground.bbox,
      terrain: ground.terrain,
      image: ground.image
        ? { dataUrl: `data:image/png;base64,${toBase64(ground.image.png)}`, scene: ground.image.scene }
        : null,
      osm: ground.osm ? { roads: ground.osm.roads, buildings: ground.osm.buildings } : null,
      notes: ground.notes.map((n) => (clientSecret ? n.split(clientSecret).join('[CDSE_SECRET]') : n)),
      built_at: new Date(now).toISOString(),
    };
    // Only a complete ground is kept: a missing part is tried again next time.
    if (scene.terrain && scene.image && scene.osm) {
      await admin.storage
        .from(BUCKET)
        .upload(path, new Blob([JSON.stringify(scene)], { type: 'application/json' }), { contentType: 'application/json', upsert: true });
    }
  }

  const [w, s, e, n] = scene.bbox ?? sceneBox(lat, lng);
  const t = Date.parse(String(alert.created_at));
  const from = new Date((Number.isFinite(t) ? t : now) - FIRES_BEFORE_MS).toISOString();
  const to = new Date(Math.min(now, (Number.isFinite(t) ? t : now) + FIRES_AFTER_MS)).toISOString();
  const { data: fires, error: firesError } = await admin
    .from('fire_detections')
    .select('id, latitude, longitude, observed_at, confidence, daynight')
    .gte('latitude', s)
    .lte('latitude', n)
    .gte('longitude', w)
    .lte('longitude', e)
    .gte('observed_at', from)
    .lte('observed_at', to)
    .neq('confidence', 'low')
    .order('observed_at', { ascending: true })
    .limit(500);

  return NextResponse.json({
    ...scene,
    cached,
    fires: firesError ? [] : fires ?? [],
    notes: firesError ? [...scene.notes, `Fires could not be read: ${firesError.message}.`] : scene.notes,
    read_at: new Date(now).toISOString(),
  });
}
