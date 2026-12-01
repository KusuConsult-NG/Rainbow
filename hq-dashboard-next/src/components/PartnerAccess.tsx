'use client';
import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Copy, Ban, RefreshCw } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { AGENCY_CODES, AGENCY_NAMES, type AgencyCode } from '@/lib/agencies';

/**
 * Partner-agency API access (intelligence layer, phase 3): HQ issues a key to
 * an agency's SYSTEM, revokes it, and reads every query made with it.
 *
 * What a key can see is fixed in the database, by the agency's tier: the
 * incidents handed to that agency (without who reported them), counts per
 * ward for the rest, fires seen from space; never a complaint against
 * security personnel. Agency PEOPLE keep using the liaison desk.
 *
 * A key is shown ONCE, when it is issued; only its hash is kept. Lost keys
 * are revoked and reissued, never recovered.
 */

interface KeyRow {
  id: string;
  agency: AgencyCode;
  label: string;
  key_prefix: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

interface QueryRow {
  id: number;
  agency: string | null;
  query: string;
  outcome: string;
  rows_out: number;
  at: string;
}

function when(iso: string | null): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
}

export default function PartnerAccess() {
  const [keys, setKeys] = useState<KeyRow[] | null>(null);
  const [log, setLog] = useState<QueryRow[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [agency, setAgency] = useState<AgencyCode>('POLICE');
  const [label, setLabel] = useState('');
  const [issued, setIssued] = useState<{ key: string; agency: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [k, q] = await Promise.all([
      fetch('/api/admin/partner-keys', { cache: 'no-store' }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => ({})) })),
      supabase.from('partner_api_queries').select('id, agency, query, outcome, rows_out, at').order('at', { ascending: false }).limit(100),
    ]);
    if (!k.ok) setProblem(k.body.error || 'The keys could not be read.');
    else setKeys((k.body.keys ?? []) as KeyRow[]);
    if (q.error) setProblem(`The query log could not be read: ${q.error.message}`);
    else setLog((q.data ?? []) as QueryRow[]);
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (alive) await load();
    })();
    return () => {
      alive = false;
    };
  }, [load]);

  const issue = async () => {
    setBusy(true);
    setProblem(null);
    const res = await fetch('/api/admin/partner-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agency, label }),
    });
    const body = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) {
      setProblem(body.error || 'The key was not issued.');
      return;
    }
    setIssued({ key: body.key, agency, label });
    setLabel('');
    void load();
  };

  const revoke = async (k: KeyRow) => {
    setProblem(null);
    const res = await fetch(`/api/admin/partner-keys?id=${encodeURIComponent(k.id)}`, { method: 'DELETE' });
    if (!res.ok) {
      setProblem((await res.json().catch(() => ({}))).error || 'The key was not revoked.');
      return;
    }
    void load();
  };

  const cell = { padding: '8px 10px', fontSize: 12, borderBottom: '1px solid var(--border)', textAlign: 'left' as const };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h2 style={{ fontSize: 18, fontWeight: 900, fontFamily: 'var(--font-outfit), sans-serif' }}>PARTNER AGENCY API</h2>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, maxWidth: 720, lineHeight: 1.6 }}>
          A partner agency&rsquo;s system reads the picture with a key issued here, read-only, as REST or as MCP tools.
          It sees the incidents handed to that agency (without who reported them), open incidents per ward for the
          rest of the state (counts only) and fires seen from space. Never a complaint against security personnel.
          Every query is listed below. Agency staff keep using the liaison desk.
        </p>
      </div>

      {problem && <p role="alert" style={{ fontSize: 12, fontWeight: 700, color: 'var(--duress)' }}>{problem}</p>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <select
          aria-label="Agency"
          value={agency}
          onChange={(e) => setAgency(e.target.value as AgencyCode)}
          style={{ padding: '8px 10px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-primary)', fontSize: 12 }}
        >
          {AGENCY_CODES.map((c) => (
            <option key={c} value={c}>{AGENCY_NAMES[c]}</option>
          ))}
        </select>
        <input
          aria-label="What system the key is for"
          placeholder="What system is it for? e.g. State CP's office dashboard"
          value={label}
          maxLength={120}
          onChange={(e) => setLabel(e.target.value)}
          style={{ flex: '1 1 260px', padding: '8px 10px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-primary)', fontSize: 12 }}
        />
        <button
          onClick={issue}
          disabled={busy || !label.trim()}
          style={{ padding: '8px 14px', borderRadius: 'var(--radius-control)', border: '1px solid var(--primary)', background: 'var(--primary-dim)', color: 'var(--primary)', fontWeight: 800, fontSize: 11, cursor: busy ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <KeyRound size={12} /> ISSUE KEY
        </button>
      </div>

      {issued && (
        <div data-testid="issued-key" role="status" style={{ padding: 14, borderRadius: 'var(--radius-card)', border: '1px solid var(--warning)', background: 'var(--warning-dim)' }}>
          <p style={{ fontSize: 12, fontWeight: 800, margin: 0 }}>
            Key for {AGENCY_NAMES[issued.agency as AgencyCode] ?? issued.agency}, {issued.label}. Copy it now: it will not be shown again.
          </p>
          <code style={{ display: 'block', marginTop: 8, fontSize: 12, wordBreak: 'break-all' }}>{issued.key}</code>
          <button
            onClick={() => void navigator.clipboard?.writeText(issued.key)}
            style={{ marginTop: 8, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-secondary)', fontWeight: 800, fontSize: 11, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <Copy size={11} /> COPY
          </button>
        </div>
      )}

      <div>
        <p style={{ fontSize: 9, fontWeight: 900, color: 'var(--text-muted)', letterSpacing: 1.5, marginBottom: 8 }}>KEYS</p>
        {keys === null ? (
          <p style={{ fontSize: 12, color: 'var(--text-dim)' }}>Loading…</p>
        ) : keys.length === 0 ? (
          <p data-testid="no-keys" style={{ fontSize: 12, color: 'var(--text-dim)' }}>No keys issued. No partner system can read the picture.</p>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                {['Agency', 'System', 'Key starts', 'Issued', 'Last used', ''].map((h) => (
                  <th key={h} style={{ ...cell, fontSize: 10, color: 'var(--text-muted)', fontWeight: 800 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id} data-testid="key-row" style={{ opacity: k.revoked_at ? 0.55 : 1 }}>
                  <td style={cell}>{k.agency}</td>
                  <td style={cell}>{k.label}</td>
                  <td style={{ ...cell, fontFamily: 'monospace' }}>{k.key_prefix}…</td>
                  <td style={cell}>{when(k.created_at)}</td>
                  <td style={cell}>{when(k.last_used_at)}</td>
                  <td style={cell}>
                    {k.revoked_at ? (
                      <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--text-dim)' }}>REVOKED {when(k.revoked_at)}</span>
                    ) : (
                      <button
                        onClick={() => revoke(k)}
                        aria-label={`Revoke the ${k.agency} key for ${k.label}`}
                        style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid var(--duress)', background: 'transparent', color: 'var(--duress)', fontWeight: 800, fontSize: 10, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      >
                        <Ban size={11} /> REVOKE
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div>
        <p style={{ fontSize: 9, fontWeight: 900, color: 'var(--text-muted)', letterSpacing: 1.5, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
          LAST 100 QUERIES
          <button onClick={load} aria-label="Reload the query log" style={{ border: 'none', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>
            <RefreshCw size={11} />
          </button>
        </p>
        {log !== null && log.length === 0 && <p data-testid="no-queries" style={{ fontSize: 12, color: 'var(--text-dim)' }}>No queries yet.</p>}
        {log !== null && log.length > 0 && (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              {log.map((q) => (
                <tr key={q.id} data-testid="query-row">
                  <td style={cell}>{when(q.at)}</td>
                  <td style={cell}>{q.agency ?? 'unknown key'}</td>
                  <td style={cell}>{q.query}</td>
                  <td style={{ ...cell, fontWeight: 800, color: q.outcome === 'OK' ? 'var(--success)' : 'var(--duress)' }}>{q.outcome}</td>
                  <td style={cell}>{q.rows_out} rows</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
