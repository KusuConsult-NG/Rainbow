'use client';
import { useCallback, useEffect, useState } from 'react';
import { Satellite, Loader2, RefreshCw } from 'lucide-react';

/**
 * Sentinel-2 burn evidence for one incident (intelligence layer, phase 2C),
 * in the incident's detail panel. HQ only: the route checks, and the pictures
 * are short-lived links to a private bucket.
 *
 * It shows the before and after images of a 3 km square around the incident,
 * the burn map between them, and the burned area by severity, ALWAYS with the
 * two capture dates printed on the images. A satellite picture of a place is
 * easy to read as a picture of now; these are days old, and the dates are
 * what stop anyone acting on them as if they were live.
 *
 * Asked for, never automatic: each request uses the Copernicus allowance, and
 * an incident a few hours old has no "after" image yet anyway.
 */

interface Evidence {
  id: string;
  status: 'DONE' | 'NO_CLEAR_IMAGE' | 'TOO_CLOUDY' | 'FAILED';
  summary: string;
  error: string | null;
  before_at: string | null;
  before_cloud: number | null;
  after_at: string | null;
  after_cloud: number | null;
  burned_ha: number | string | null;
  by_class: Record<string, number> | null;
  clear_share: number | null;
  created_at: string;
  images?: { before: string | null; after: string | null; dnbr: string | null };
}

const CLASS_WORDS: [string, string][] = [
  ['HIGH', 'High'],
  ['MODERATE_HIGH', 'Moderate-high'],
  ['MODERATE_LOW', 'Moderate-low'],
  ['LOW', 'Low'],
];

const STATUS_COLOUR: Record<Evidence['status'], string> = {
  DONE: 'var(--primary)',
  NO_CLEAR_IMAGE: 'var(--warning)',
  TOO_CLOUDY: 'var(--warning)',
  FAILED: 'var(--duress)',
};

/** "5 Mar 2026, 10:12 UTC": the capture time, said in full on every picture. */
export function captured(iso: string | null): string {
  if (!iso) return 'date unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'date unknown';
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}, ${d.toISOString().slice(11, 16)} UTC`;
}

function Picture({ src, label, when, cloud }: { src: string | null | undefined; label: string; when: string; cloud?: number | null }) {
  return (
    <figure style={{ margin: 0, flex: '1 1 160px', minWidth: 0 }}>
      {src ? (
        // A signed link to a private bucket, minutes old: not something the
        // image optimiser should fetch or cache.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={`${label}, captured ${when}`} style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--input-bg)' }} />
      ) : (
        <div style={{ width: '100%', aspectRatio: '1 / 1', borderRadius: 10, border: '1px dashed var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'var(--text-dim)' }}>
          no picture
        </div>
      )}
      <figcaption style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.4 }}>
        <strong style={{ color: 'var(--text-primary)' }}>{label}</strong>
        <br />
        {when}
        {typeof cloud === 'number' ? ` · scene ${Math.round(cloud)}% cloud` : ''}
      </figcaption>
    </figure>
  );
}

export default function BurnScarEvidence({ alertId, hasGps }: { alertId: string; hasGps: boolean }) {
  const [latest, setLatest] = useState<Evidence | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/intel/burn-scar?alert_id=${encodeURIComponent(alertId)}`, { cache: 'no-store' });
    const body = (await res.json().catch(() => ({}))) as { evidence?: Evidence[]; error?: string };
    if (!res.ok) {
      setProblem(body.error || `could not load (HTTP ${res.status})`);
    } else {
      setProblem(null);
      setLatest(body.evidence?.[0] ?? null);
    }
    setLoaded(true);
  }, [alertId]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (alive) await load();
    })();
    return () => {
      alive = false;
    };
  }, [load]);

  const request = async () => {
    setBusy(true);
    setProblem(null);
    const res = await fetch('/api/intel/burn-scar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert_id: alertId }),
    });
    const body = (await res.json().catch(() => ({}))) as { evidence?: Evidence; error?: string };
    setBusy(false);
    if (!res.ok || !body.evidence) {
      setProblem(body.error || `the request failed (HTTP ${res.status})`);
      if (res.status === 502) void load();
      return;
    }
    setLatest(body.evidence);
  };

  const ha = latest?.burned_ha == null ? null : Number(latest.burned_ha);

  return (
    <div data-testid="burn-scar" style={{ padding: 20, background: 'var(--input-bg)', borderRadius: 20, border: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h4 style={{ fontSize: 9, fontWeight: 900, color: 'var(--primary)', letterSpacing: 1.5, textTransform: 'uppercase', margin: 0, fontFamily: 'var(--font-outfit), sans-serif' }}>
          <Satellite size={12} style={{ verticalAlign: -2, marginRight: 6 }} />
          SATELLITE BURN EVIDENCE
        </h4>
        <button
          onClick={request}
          disabled={busy || !hasGps}
          title={hasGps ? undefined : 'This incident has no GPS position, so there is no place to look at.'}
          style={{ marginLeft: 'auto', padding: '7px 12px', borderRadius: 'var(--radius-control)', border: '1px solid var(--primary)', background: 'var(--primary-dim)', color: 'var(--primary)', fontWeight: 800, fontSize: 11, cursor: busy ? 'wait' : hasGps ? 'pointer' : 'not-allowed', opacity: hasGps ? 1 : 0.5, display: 'flex', alignItems: 'center', gap: 6 }}
        >
          {busy ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <RefreshCw size={12} />}
          {busy ? 'ASKING COPERNICUS…' : latest ? 'CHECK AGAIN' : 'REQUEST EVIDENCE'}
        </button>
      </div>
      <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '8px 0 0', lineHeight: 1.5 }}>
        Sentinel-2 images of a 3 km square, the clearest before and after the incident, compared with the burn index (dNBR).
        Images are days old, not live, and show that ground burned, not who burned it.
        {!hasGps && ' This incident has no GPS position, so there is no place to look at.'}
      </p>

      {problem && (
        <p role="alert" style={{ fontSize: 12, fontWeight: 700, color: 'var(--duress)', margin: '10px 0 0' }}>{problem}</p>
      )}
      {!loaded && !problem && (
        <p style={{ fontSize: 11, color: 'var(--text-dim)', margin: '10px 0 0' }}>Loading…</p>
      )}
      {loaded && !latest && !problem && (
        <p data-testid="burn-scar-none" style={{ fontSize: 11, color: 'var(--text-dim)', margin: '10px 0 0' }}>
          Not requested yet for this incident.
        </p>
      )}

      {latest && (
        <div data-testid="burn-scar-result" data-status={latest.status} style={{ marginTop: 12 }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: STATUS_COLOUR[latest.status], margin: 0, lineHeight: 1.5 }}>
            {latest.summary}
          </p>
          {latest.status === 'FAILED' && latest.error && (
            <p style={{ fontSize: 11, color: 'var(--text-dim)', margin: '4px 0 0' }}>{latest.error}</p>
          )}
          {ha !== null && latest.by_class && latest.status === 'DONE' && (
            <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '6px 0 0' }}>
              {CLASS_WORDS.map(([k, w]) => `${w} ${latest.by_class?.[k] ?? 0} ha`).join(' · ')}
            </p>
          )}
          {latest.images && (latest.images.before || latest.images.after) && (
            <div style={{ display: 'flex', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>
              <Picture src={latest.images.before} label="Before" when={captured(latest.before_at)} cloud={latest.before_cloud} />
              <Picture src={latest.images.after} label="After" when={captured(latest.after_at)} cloud={latest.after_cloud} />
              <Picture
                src={latest.images.dnbr}
                label="Burned ground between them"
                when={`${captured(latest.before_at)} to ${captured(latest.after_at)}`}
              />
            </div>
          )}
          <p style={{ fontSize: 10, color: 'var(--text-dim)', margin: '10px 0 0' }}>
            Requested {captured(latest.created_at)}. Contains modified Copernicus Sentinel data.
          </p>
        </div>
      )}
    </div>
  );
}
