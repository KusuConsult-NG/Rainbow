'use client';
import { useCallback, useEffect, useState } from 'react';
import { Flame, Check, X, RefreshCw, Loader2, MapPin, SignalZero } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { freshness, type PolledLayer } from '@/lib/layer-freshness';

/**
 * Advisories to HQ from the intelligence layer: unusual night fires (phase
 * 2B) and wards gone quiet (phase 3, lib/ward-silence.ts: many phones in one
 * ward stopped checking in while the wards around it carried on).
 *
 * Phase 2B. After each fire fetch the server compares the night's fires in
 * each ward with that ward's own history for the time of year (the seasonal
 * baseline) and raises an advisory when a ward burns at night where it has
 * not before, or far beyond its busiest year (lib/fire-advisory.ts). This is
 * where HQ reads them and records its review. HQ reviews every one: the plan
 * says so, and the database lets nobody else read them.
 *
 * AN ADVISORY IS NOT AN ALARM. It is "this ward burned tonight in a way it
 * has not in N years; someone should look", with the history beside it, so
 * the officer can judge it. Most fires seen from space are farm burning, and
 * the rule is there to find the rest without burying HQ in them.
 *
 * The panel says how current it is (the advisory step's own runs), and says
 * plainly when there is no baseline yet, so an empty list is never mistaken
 * for a quiet state.
 */

export interface Advisory {
  id: string;
  kind?: 'UNUSUAL_NIGHT_FIRE' | 'WARD_SILENCE';
  rule: 'RARE' | 'SURGE' | 'SILENCE';
  geo_lga: string;
  geo_ward: string;
  night_of: string;
  fire_cells: number | null;
  first_seen_at: string;
  last_seen_at: string;
  latitude: number;
  longitude: number;
  headline: string;
  evidence: { years?: number[]; history?: number[]; usual?: number; phones_now?: number } | null;
  status: 'NEW' | 'ACKNOWLEDGED' | 'DISMISSED';
  reviewed_at: string | null;
  review_note: string | null;
}

interface Run {
  feed?: string;
  ran_at: string;
  ok: boolean;
  error: string | null;
}

/** How long a reviewed advisory stays on the board, for the next shift. */
export const REVIEWED_SHOWN_MS = 72 * 3_600_000;

/** A check's freshness, from its runs: FIRE_ADVISORIES every 30 min, WARD_CHECK_INS every 15. */
export function advisoriesFeed(
  runs: Run[] | null,
  readError: string | null,
  name = 'Fire advisories',
  everyMs = 30 * 60_000,
): PolledLayer {
  const newest = runs?.[0];
  const lastGood = runs?.find((r) => r.ok);
  return {
    kind: 'polled',
    name,
    everyMs,
    lastRunAt: newest ? Date.parse(newest.ran_at) : null,
    lastOkAt: lastGood ? Date.parse(lastGood.ran_at) : null,
    lastError: newest && !newest.ok ? newest.error || 'failed' : null,
    readError,
  };
}

/** "2019 0 · 2020 0 · … · 2025 2": the ward's night fires in these weeks, per year. */
export function historyLine(evidence: Advisory['evidence']): string | null {
  const years = evidence?.years ?? [];
  const history = evidence?.history ?? [];
  if (years.length === 0 || years.length !== history.length) return null;
  return years.map((y, i) => `${y} ${history[i]}`).join(' · ');
}

/** "30 · 29 · 31 · 30 · 28 · 30 → now 4": phones checked in per 15 minutes before the quiet window. */
export function silenceLine(evidence: Advisory['evidence']): string | null {
  const history = evidence?.history ?? [];
  if (typeof evidence?.phones_now !== 'number' || typeof evidence?.usual !== 'number' || history.length === 0) return null;
  return `${history.join(' · ')} → now ${evidence.phones_now}`;
}

const RULE_WORDS: Record<Advisory['rule'], string> = {
  RARE: 'NO NIGHT FIRES HERE BEFORE',
  SURGE: 'FAR ABOVE ITS BUSIEST YEAR',
  SILENCE: 'WARD GONE QUIET',
};

const STATE_COLOUR = { LIVE: 'var(--success)', CONNECTING: 'var(--warning)', DOWN: 'var(--duress)', STATIC: 'var(--text-dim)' };

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
}

async function loadBoard(now: number): Promise<{ advisories: Advisory[] | null; runs: Run[] | null; error: string | null }> {
  const since = new Date(now - REVIEWED_SHOWN_MS).toISOString();
  const [adv, runs] = await Promise.all([
    supabase
      .from('intel_advisories')
      .select('id, kind, rule, geo_lga, geo_ward, night_of, fire_cells, first_seen_at, last_seen_at, latitude, longitude, headline, evidence, status, reviewed_at, review_note')
      // Every open one, however old, and the reviewed ones of the last three
      // days. The timestamp is quoted: inside `or=`, PostgREST treats `.` and
      // `:` as syntax unless the value is in double quotes.
      .or(`status.eq.NEW,reviewed_at.gte."${since}"`)
      .order('night_of', { ascending: false })
      .order('fire_cells', { ascending: false })
      .limit(200),
    supabase
      .from('intel_ingest_runs')
      .select('feed, ran_at, ok, error')
      .in('feed', ['FIRE_ADVISORIES', 'WARD_CHECK_INS'])
      .order('ran_at', { ascending: false })
      .limit(60),
  ]);
  return {
    advisories: adv.error ? null : ((adv.data ?? []) as Advisory[]),
    runs: runs.error ? null : ((runs.data ?? []) as Run[]),
    error: adv.error?.message || runs.error?.message || null,
  };
}

export default function FireAdvisories({ onOpenCount }: { onOpenCount?: (n: number) => void }) {
  const [advisories, setAdvisories] = useState<Advisory[] | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    const t = Date.now();
    const board = await loadBoard(t);
    setNow(t);
    setReadError(board.error);
    if (board.advisories) {
      setAdvisories(board.advisories);
      onOpenCount?.(board.advisories.filter((a) => a.status === 'NEW').length);
    }
    if (board.runs) setRuns(board.runs);
  }, [onOpenCount]);

  // The step runs every 30 minutes; a minute's poll is cheap and means a new
  // advisory is on screen well inside the minute HQ is asked to review in.
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (alive) await load();
    };
    void tick();
    const t = setInterval(tick, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [load]);

  const review = async (a: Advisory, status: 'ACKNOWLEDGED' | 'DISMISSED') => {
    setBusy(a.id);
    setReviewError(null);
    const { data: { user } } = await supabase.auth.getUser();
    const note = (notes[a.id] ?? '').trim();
    const { error } = await supabase
      .from('intel_advisories')
      .update({
        status,
        reviewed_by: user?.id ?? null,
        reviewed_at: new Date().toISOString(),
        review_note: note ? note.slice(0, 500) : null,
      })
      // Only an open one: two officers on one advisory, the first review stands.
      .eq('status', 'NEW')
      .eq('id', a.id);
    setBusy(null);
    if (error) {
      setReviewError(`Your review was not saved: ${error.message}`);
      return;
    }
    void load();
  };

  const feed = freshness(advisoriesFeed(runs?.filter((r) => (r.feed ?? 'FIRE_ADVISORIES') === 'FIRE_ADVISORIES') ?? null, readError), now);
  const quiet = freshness(
    advisoriesFeed(runs?.filter((r) => r.feed === 'WARD_CHECK_INS') ?? null, readError, 'Ward check-ins', 15 * 60_000),
    now,
  );
  const notRunning = [feed.state !== 'LIVE' && 'night fires', quiet.state !== 'LIVE' && 'quiet wards'].filter(Boolean).join(' or ');
  const open = (advisories ?? []).filter((a) => a.status === 'NEW');
  const reviewed = (advisories ?? []).filter((a) => a.status !== 'NEW');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h2 style={{ fontSize: 18, fontWeight: 900, fontFamily: 'var(--font-outfit), sans-serif' }}>
          ADVISORIES
        </h2>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, maxWidth: 680, lineHeight: 1.6 }}>
          <strong>Night fires:</strong> a fire seen from space at night in a ward that, at this time of year,
          has had none in the years on record, or far more than in its busiest year. Most fires seen from space
          are farm burning; these are the ones that do not fit. <strong>Wards gone quiet:</strong> many phones in one
          ward stopped checking in while the wards around it carried on. A mast or power fault can look the same.
          An advisory is a prompt to look, not a confirmed incident. Review each one.
        </p>
        <p data-testid="advisories-freshness" data-state={feed.state} style={{ fontSize: 11, fontWeight: 700, color: STATE_COLOUR[feed.state], marginTop: 8 }}>
          NIGHT FIRES · {feed.state} · {feed.text}
        </p>
        <p data-testid="silence-freshness" data-state={quiet.state} style={{ fontSize: 11, fontWeight: 700, color: STATE_COLOUR[quiet.state], marginTop: 4 }}>
          QUIET WARDS · {quiet.state} · {quiet.text}
        </p>
      </div>

      {readError && (
        <div role="alert" style={{ padding: 16, borderRadius: 'var(--radius-card)', background: 'var(--duress-dim)', border: '1px solid var(--duress)', color: 'var(--duress)', fontSize: 12, fontWeight: 700 }}>
          The advisories could not be read, so this board is not telling you anything right now. Treat it as unknown, not as empty.
          <button onClick={load} style={{ marginLeft: 12, padding: '6px 12px', borderRadius: 8, border: '1px solid var(--duress)', background: 'transparent', color: 'var(--duress)', fontWeight: 800, fontSize: 11, cursor: 'pointer' }}>
            <RefreshCw size={11} style={{ verticalAlign: -1, marginRight: 4 }} />RETRY
          </button>
        </div>
      )}

      {reviewError && (
        <p role="alert" style={{ fontSize: 12, fontWeight: 700, color: 'var(--duress)' }}>{reviewError}</p>
      )}

      {advisories === null && !readError && (
        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          <Loader2 size={13} style={{ verticalAlign: -2, marginRight: 6, animation: 'spin 1s linear infinite' }} />
          Loading…
        </p>
      )}

      {advisories !== null && open.length === 0 && (
        <p data-testid="advisories-empty" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {!notRunning
            ? 'No open advisories. The last checks found no unusual night fire and no ward gone quiet.'
            : `No open advisories, but the check is not running for ${notRunning} (see above), so that says nothing about tonight.`}
        </p>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {open.map((a) => {
          const silent = a.rule === 'SILENCE';
          const history = silent ? silenceLine(a.evidence) : historyLine(a.evidence);
          return (
            <div
              key={a.id}
              data-testid="advisory"
              style={{
                display: 'flex',
                gap: 14,
                padding: 16,
                borderRadius: 'var(--radius-card)',
                background: 'var(--bg-card)',
                border: '1px solid var(--border)',
                borderLeft: '3px solid var(--duress)',
              }}
            >
              <div style={{ color: 'var(--duress)', flexShrink: 0, marginTop: 2 }}>
                {silent ? <SignalZero size={18} /> : <Flame size={18} />}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13, fontWeight: 800 }}>
                    {a.geo_ward} · {a.geo_lga}
                  </strong>
                  <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--duress)', letterSpacing: 0.6 }}>
                    {RULE_WORDS[a.rule]}
                  </span>
                  <span style={{ fontSize: 10, color: 'var(--text-dim)', marginLeft: 'auto' }}>
                    seen {when(a.first_seen_at)}
                    {a.last_seen_at !== a.first_seen_at ? ` to ${when(a.last_seen_at)}` : ''} WAT
                  </span>
                </div>
                <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '6px 0 0', lineHeight: 1.5 }}>{a.headline}</p>
                {history && (
                  <p style={{ fontSize: 11, color: 'var(--text-dim)', margin: '4px 0 0' }}>
                    {silent ? 'Phones checked in per 15 minutes before it went quiet: ' : 'Night fires in this ward at this time of year, by year: '}
                    {history}
                  </p>
                )}
                <p style={{ fontSize: 11, color: 'var(--text-dim)', margin: '4px 0 0', fontFamily: 'monospace' }}>
                  <MapPin size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
                  {a.latitude.toFixed(4)}°N, {a.longitude.toFixed(4)}°E{silent ? ' (the ward’s centre: no phone’s position is known)' : ''}
                </p>
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    aria-label={`Note on the ${a.geo_ward} advisory`}
                    placeholder="Note (optional): what was done"
                    value={notes[a.id] ?? ''}
                    maxLength={500}
                    onChange={(e) => setNotes((n) => ({ ...n, [a.id]: e.target.value }))}
                    style={{ flex: '1 1 220px', padding: '7px 10px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-primary)', fontSize: 12 }}
                  />
                  <button
                    onClick={() => review(a, 'ACKNOWLEDGED')}
                    disabled={busy === a.id}
                    style={{ padding: '7px 12px', borderRadius: 'var(--radius-control)', border: '1px solid var(--success)', background: 'var(--success-dim)', color: 'var(--success)', fontWeight: 800, fontSize: 11, cursor: busy === a.id ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 5 }}
                  >
                    <Check size={12} />
                    {busy === a.id ? 'SAVING…' : 'ACKNOWLEDGE'}
                  </button>
                  <button
                    onClick={() => review(a, 'DISMISSED')}
                    disabled={busy === a.id}
                    style={{ padding: '7px 12px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-secondary)', fontWeight: 800, fontSize: 11, cursor: busy === a.id ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 5 }}
                  >
                    <X size={12} />
                    DISMISS
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {reviewed.length > 0 && (
        <div>
          <p style={{ fontSize: 9, fontWeight: 900, color: 'var(--text-muted)', letterSpacing: 1.5, marginBottom: 8 }}>
            REVIEWED IN THE LAST 3 DAYS
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {reviewed.map((a) => (
              <div key={a.id} data-testid="advisory-reviewed" style={{ fontSize: 12, color: 'var(--text-muted)', padding: '8px 12px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)' }}>
                <strong style={{ color: a.status === 'ACKNOWLEDGED' ? 'var(--success)' : 'var(--text-dim)', fontWeight: 800, fontSize: 10, letterSpacing: 0.6, marginRight: 8 }}>
                  {a.status}
                </strong>
                {a.geo_ward} · {a.geo_lga} · night of {a.night_of}
                {a.reviewed_at ? ` · ${when(a.reviewed_at)} WAT` : ''}
                {a.review_note ? ` · “${a.review_note}”` : ''}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
