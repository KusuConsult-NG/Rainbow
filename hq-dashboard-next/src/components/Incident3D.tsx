'use client';
import { useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { Box, Pause, Play, X } from 'lucide-react';

import { timelineFromAlert, type TimelineAlert } from '@/lib/incident-timeline';
import { channelOf } from '@/lib/corroboration';
import { categoryOf } from '@/lib/alert-category';
import { ageText, replayEvents, replaySpan, shownAt, type ReplayEvent, type SceneAnswer } from '@/lib/scene-mesh';
import type { Alert } from '@/app/dashboard/types';

/**
 * The 3D incident view (intelligence layer, phase 3; the plan's seventh
 * component). HQ opens an incident in 3D: the ward's terrain with the latest
 * clear satellite image on it, OpenStreetMap roads and buildings where they
 * are mapped, and a time slider that replays the incident in order: each
 * report, the reporting handset's route, fires seen from space and the
 * incident's log.
 *
 * The plan's warning, kept here: the ground image is days or weeks old and is
 * never the live picture. Its capture date is printed on the view, and each
 * live layer says how old it is. Unit movements are not in the replay because
 * Rainbow keeps only each unit's current position, not a history; the view
 * says so rather than drawing a trail it does not have.
 */

const Scene3DCanvas = dynamic(() => import('./Scene3DCanvas'), {
  ssr: false,
  loading: () => <p style={{ color: 'var(--text-muted)', fontSize: 12, padding: 16 }}>Loading the 3D view…</p>,
});

const WAT: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' };
const when = (ms: number) => new Date(ms).toLocaleString('en-GB', WAT);
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });

const KIND_COLOUR: Record<ReplayEvent['kind'], string> = {
  REPORT: 'var(--duress)',
  ROUTE: 'var(--info)',
  FIRE: 'var(--warning)',
  LOG: 'var(--text-muted)',
};

export interface Incident3DProps {
  alert: Alert;
  /** Every report folded into this incident (the card's member_ids). */
  reports: Alert[];
  /** The reporting handset's route, or null while it loads. */
  route: { latitude: number; longitude: number; recorded_at: string }[] | null;
}

/** The replay's inputs from what the console holds. Reporter identity is not used. */
export function replayFor(alert: Alert, reports: Alert[], route: Incident3DProps['route'], fires: SceneAnswer['fires']): ReplayEvent[] {
  return replayEvents({
    reports: reports.map((r) => ({
      id: r.id,
      latitude: (r.latitude ?? r.lat) as number | null | undefined,
      longitude: (r.longitude ?? r.lng) as number | null | undefined,
      created_at: r.created_at ?? null,
      channel: channelOf(r),
      category: categoryOf(r),
    })),
    route: route ?? [],
    fires,
    // Only entries with a time of their own: the timeline places an untimed
    // escalation at the last update and an undated resolution at "now",
    // which is right for a list and wrong for a replay that draws them at
    // that moment.
    log: timelineFromAlert(alert as unknown as TimelineAlert)
      .filter((e) => e.type !== 'INITIAL_REPORT')
      .filter((e) => !/time not recorded/i.test(e.notes ?? ''))
      .filter((e) => e.type !== 'RESOLUTION' || !!alert.resolved_at)
      .map((e) => ({ timestamp: e.timestamp, type: e.type, role: e.role })),
  });
}

export default function Incident3D({ alert, reports, route }: Incident3DProps) {
  const [open, setOpen] = useState(false);
  const [scene, setScene] = useState<SceneAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [t, setT] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [exaggeration, setExaggeration] = useState(1.5);

  const lat = Number(alert.latitude ?? alert.lat);
  const hasGps = (alert.latitude ?? alert.lat) != null && Number.isFinite(lat);

  const load = async () => {
    setOpen(true);
    setError(null);
    if (scene) return;
    const res = await fetch(`/api/intel/scene?alert_id=${encodeURIComponent(alert.id)}`, { cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) setError(body.error || `The 3D view could not be built (${res.status}).`);
    else setScene(body as SceneAnswer);
  };

  const events = useMemo(() => (scene ? replayFor(alert, reports, route, scene.fires) : []), [scene, alert, reports, route]);
  const isOpen = alert.status !== 'RESOLVED' && alert.status !== 'CANCELLED';
  const readAt = scene ? Date.parse(scene.read_at) : 0;
  const span = useMemo(() => replaySpan(events, isOpen, readAt), [events, isOpen, readAt]);
  const at = t ?? span?.to ?? 0;

  // Play: two minutes of incident a frame, about forty seconds for a busy day.
  useEffect(() => {
    if (!playing || !span) return;
    const step = Math.max(60_000, (span.to - span.from) / 400);
    const timer = setInterval(() => {
      setT((prev) => {
        const next = (prev ?? span.from) + step;
        if (next >= span.to) {
          setPlaying(false);
          return span.to;
        }
        return next;
      });
    }, 100);
    return () => clearInterval(timer);
  }, [playing, span]);

  const shown = useMemo(() => shownAt(events, at), [events, at]);
  const recent = shown.slice(-8).reverse();

  if (!hasGps) return null;

  return (
    <>
      <button
        onClick={() => void load()}
        aria-label="Open this incident in 3D"
        style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid var(--primary)', background: 'var(--primary-dim)', color: 'var(--primary)', fontWeight: 800, fontSize: 11, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}
      >
        <Box size={12} /> 3D VIEW
      </button>

      {open && (
        <div role="dialog" aria-label="3D incident view" style={{ position: 'fixed', inset: 0, zIndex: 3000, background: 'var(--bg-primary)', color: 'var(--text-primary)', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', borderBottom: '1px solid var(--border)' }}>
            <strong style={{ fontSize: 13, letterSpacing: 1 }}>3D INCIDENT VIEW</strong>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{categoryOf(alert)} · {alert.geo_ward || 'ward not recorded'}, {alert.geo_lga || 'LGA not recorded'}</span>
            <span style={{ flex: 1 }} />
            <button onClick={() => { setOpen(false); setPlaying(false); }} aria-label="Close the 3D view" style={{ background: 'transparent', border: 'none', color: 'var(--text-primary)', cursor: 'pointer' }}>
              <X size={18} />
            </button>
          </div>

          <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
            {error && <p role="alert" style={{ padding: 16, color: 'var(--duress)', fontSize: 13, fontWeight: 700 }}>{error}</p>}
            {!error && !scene && <p role="status" style={{ padding: 16, fontSize: 12, color: 'var(--text-muted)' }}>Fetching the terrain, the satellite image and the map…</p>}
            {scene && <Scene3DCanvas scene={scene} shown={shown} exaggeration={exaggeration} />}

            {scene && (
              <div data-testid="scene-legend" style={{ position: 'absolute', top: 12, left: 12, maxWidth: 380, background: 'var(--glass)', border: '1px solid var(--border)', borderRadius: 10, padding: 12, fontSize: 11, lineHeight: 1.55 }}>
                <p data-testid="scene-ground-date" style={{ margin: 0, fontWeight: 800, color: 'var(--warning)' }}>
                  {scene.image
                    ? `Ground image: Sentinel-2, captured ${day(scene.image.scene.datetime)} (${ageText(readAt - Date.parse(scene.image.scene.datetime))} old). NOT live.`
                    : 'No ground image: the terrain is shaded plain.'}
                </p>
                <p style={{ margin: '4px 0 0' }}>Terrain: {scene.terrain ? 'Copernicus DEM GLO-30 (30 m)' : 'not available, drawn flat'}.</p>
                <p style={{ margin: '2px 0 0' }}>
                  Roads and buildings: {scene.osm ? `${scene.osm.roads.length} roads, ${scene.osm.buildings.length} buildings, © OpenStreetMap contributors` : 'not available'}.
                </p>
                <p style={{ margin: '2px 0 0' }}>
                  <span style={{ color: KIND_COLOUR.REPORT }}>●</span> reports · <span style={{ color: KIND_COLOUR.ROUTE }}>━</span> reporting handset&rsquo;s route ·{' '}
                  <span style={{ color: KIND_COLOUR.FIRE }}>●</span> fires from space (NASA FIRMS). Read {when(readAt)}.
                </p>
                <p style={{ margin: '2px 0 0', color: 'var(--text-muted)' }}>Not in the replay: unit movements (only each unit&rsquo;s current position is kept).</p>
                {scene.notes.map((n) => (
                  <p key={n} data-testid="scene-note" style={{ margin: '4px 0 0', color: 'var(--warning)' }}>{n}</p>
                ))}
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                  Relief ×
                  <select aria-label="Relief exaggeration" value={exaggeration} onChange={(e) => setExaggeration(Number(e.target.value))} style={{ background: 'var(--input-bg)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 11 }}>
                    {[1, 1.5, 2, 3].map((x) => <option key={x} value={x}>{x}</option>)}
                  </select>
                </label>
              </div>
            )}

            {scene && (
              <div data-testid="scene-events" style={{ position: 'absolute', top: 12, right: 12, width: 300, background: 'var(--glass)', border: '1px solid var(--border)', borderRadius: 10, padding: 12, fontSize: 11 }}>
                <p style={{ margin: 0, fontWeight: 800 }}>{shown.length} of {events.length} events by {when(at)}</p>
                <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0 0' }}>
                  {recent.map((e, i) => (
                    <li key={`${e.at}-${i}`} data-testid="scene-event" style={{ display: 'flex', gap: 6, padding: '2px 0' }}>
                      <span style={{ color: KIND_COLOUR[e.kind] }}>●</span>
                      <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{when(e.at)}</span>
                      <span>{e.label}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {scene && span && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', borderTop: '1px solid var(--border)' }}>
              <button
                onClick={() => {
                  if (!playing && at >= span.to) setT(span.from);
                  setPlaying((p) => !p);
                }}
                aria-label={playing ? 'Pause the replay' : 'Play the replay'}
                style={{ background: 'var(--input-bg)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 8, padding: '6px 10px', cursor: 'pointer' }}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
              </button>
              <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{when(span.from)}</span>
              <input
                type="range"
                aria-label="Replay time"
                min={span.from}
                max={span.to}
                step={60_000}
                value={at}
                onChange={(e) => {
                  setPlaying(false);
                  setT(Number(e.target.value));
                }}
                style={{ flex: 1 }}
              />
              <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{isOpen ? `${when(span.to)} (now)` : when(span.to)}</span>
            </div>
          )}
          {scene && !span && <p style={{ padding: '10px 16px', fontSize: 11, color: 'var(--text-muted)' }}>Nothing to replay: no event of this incident has a valid time.</p>}
        </div>
      )}
    </>
  );
}
