'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquareText, Send, Flag, Undo2, Database, AlertTriangle } from 'lucide-react';
import { supabase } from '@/lib/supabase';

/**
 * "Ask the map" (intelligence layer, phase 3C): HQ asks in English, Hausa or
 * Pidgin and gets an answer read from Rainbow's database, with the reads
 * listed under it (lib/ask-map.ts, /api/intel/ask).
 *
 * The list of sources under an answer comes from the server's record of the
 * reads it actually made, not from the model's words, so an answer with no
 * read behind it is marked as such. Any answer can be marked wrong: the plan
 * measures the assistant by questions answered and answers marked wrong.
 */

interface SourceNote {
  tool: string;
  source: string;
  params: Record<string, unknown>;
  read_at: string;
  freshness: string;
  rows: number;
  error?: string;
}

interface Exchange {
  id: string | null;
  question: string;
  answer: string;
  sources: SourceNote[];
  stop: string;
  error?: string;
  warning?: string;
  wrong: boolean;
}

interface LogRow {
  id: string;
  asked_at: string;
  question: string;
  stop: string;
  marked_wrong_at: string | null;
}

export const EXAMPLES: { lang: string; text: string }[] = [
  { lang: 'English', text: 'How many unconfirmed reports in Riyom since 6 pm?' },
  { lang: 'English', text: 'Show fires near Bokkos tonight.' },
  { lang: 'Hausa', text: 'Rahotanni nawa ne ba a tabbatar da su ba a Riyom tun ƙarfe 6 na yamma?' },
  { lang: 'Pidgin', text: 'Wetin happen for Barkin Ladi today? How many report dey open?' },
];

const WAT: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' };

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-GB', WAT);
}

/** "RIYOM · since 1 Dec 18:00 · UNCONFIRMED" from a read's filters. */
export function filtersLine(params: Record<string, unknown>): string {
  const parts: string[] = [];
  const place = [params.ward, params.lga].filter((v) => typeof v === 'string' && v).join(', ');
  parts.push(place || 'statewide');
  if (typeof params.since === 'string') parts.push(`from ${when(params.since)}`);
  if (typeof params.until === 'string') parts.push(`to ${when(params.until)}`);
  for (const k of ['category', 'level', 'kind']) if (typeof params[k] === 'string' && params[k]) parts.push(String(params[k]));
  if (params.open_only === true) parts.push('open only');
  if (params.night_only === true) parts.push('night only');
  return parts.join(' · ');
}

export default function AskTheMap() {
  const [question, setQuestion] = useState('');
  const [thread, setThread] = useState<Exchange[]>([]);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogRow[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadLog = useCallback(async () => {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data, error } = await supabase
      .from('ask_map_questions')
      .select('id, asked_at, question, stop, marked_wrong_at')
      .gte('asked_at', since)
      .order('asked_at', { ascending: false })
      .limit(200);
    if (error) setLogError(error.message);
    else {
      setLogError(null);
      setLog((data ?? []) as LogRow[]);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (alive) await loadLog();
    })();
    return () => {
      alive = false;
    };
  }, [loadLog]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [thread.length]);

  const ask = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    setBusy(true);
    setQuestion('');
    const history = thread.filter((t) => t.answer).slice(-4).map((t) => ({ question: t.question, answer: t.answer }));
    let entry: Exchange;
    try {
      const res = await fetch('/api/intel/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: q, history }),
      });
      const body = await res.json().catch(() => ({}));
      entry = res.ok
        ? { id: body.id ?? null, question: q, answer: body.answer ?? '', sources: body.sources ?? [], stop: body.stop ?? '', warning: body.warning, wrong: false }
        : { id: body.id ?? null, question: q, answer: '', sources: [], stop: 'error', error: body.error || `The question failed (${res.status}).`, wrong: false };
    } catch (e) {
      entry = { id: null, question: q, answer: '', sources: [], stop: 'error', error: `The console server could not be reached: ${(e as Error).message}`, wrong: false };
    }
    setThread((t) => [...t, entry]);
    setBusy(false);
    void loadLog();
  };

  const markWrong = async (index: number, wrong: boolean) => {
    const e = thread[index];
    if (!e?.id) return;
    const res = await fetch('/api/intel/ask', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: e.id, wrong }),
    });
    if (res.ok) {
      setThread((t) => t.map((x, i) => (i === index ? { ...x, wrong } : x)));
      void loadLog();
    }
  };

  const answered = log?.filter((r) => r.stop !== 'error').length ?? 0;
  const markedWrong = log?.filter((r) => r.marked_wrong_at).length ?? 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 900 }}>
      <div>
        <h2 style={{ fontSize: 18, fontWeight: 900, fontFamily: 'var(--font-outfit), sans-serif', display: 'flex', alignItems: 'center', gap: 8 }}>
          <MessageSquareText size={18} /> ASK THE MAP
        </h2>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.6 }}>
          Ask in English, Hausa or Pidgin about incidents, fires seen from space and advisories. Answers come only from
          Plateau Eye&rsquo;s database, read with your own access, and list every read and its age. If the data cannot answer,
          it says so. Your question and the counts go to Claude (Anthropic) to be read; never a reporter&rsquo;s name,
          number, words or position. It describes; decisions stay with HQ.
        </p>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {EXAMPLES.map((ex) => (
          <button
            key={ex.text}
            onClick={() => void ask(ex.text)}
            disabled={busy}
            title={`Example (${ex.lang})`}
            style={{ padding: '6px 10px', borderRadius: 999, border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-secondary)', fontSize: 11, cursor: busy ? 'wait' : 'pointer', textAlign: 'left' }}
          >
            <span style={{ fontWeight: 800, color: 'var(--text-muted)', marginRight: 6 }}>{ex.lang.toUpperCase()}</span>
            {ex.text}
          </button>
        ))}
      </div>

      <div data-testid="ask-thread" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {thread.map((e, i) => (
          <div key={i} data-testid="ask-exchange" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-card)', padding: 14, background: 'var(--card-bg, transparent)' }}>
            <p style={{ fontSize: 12, fontWeight: 800, margin: 0 }}>{e.question}</p>
            {e.error ? (
              <p role="alert" style={{ fontSize: 12, fontWeight: 700, color: 'var(--duress)', marginTop: 10 }}>{e.error}</p>
            ) : (
              <p data-testid="ask-answer" style={{ fontSize: 13, marginTop: 10, whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{e.answer}</p>
            )}
            {!e.error && e.sources.length === 0 && (
              <p data-testid="ask-no-reads" style={{ fontSize: 11, fontWeight: 800, color: 'var(--warning)', marginTop: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={12} /> No database read was made for this answer. Treat any figure in it as unverified.
              </p>
            )}
            {e.stop === 'refusal' && <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>The question was declined.</p>}
            {e.stop === 'rounds' && <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>Stopped after too many reads.</p>}
            {e.warning && <p style={{ fontSize: 11, color: 'var(--warning)', marginTop: 6 }}>{e.warning}</p>}
            {e.sources.length > 0 && (
              <ul data-testid="ask-sources" style={{ listStyle: 'none', padding: 0, margin: '10px 0 0', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {e.sources.map((s, j) => (
                  <li key={j} data-testid="ask-source" style={{ fontSize: 11, color: s.error ? 'var(--duress)' : 'var(--text-muted)', display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                    <Database size={11} style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                      <strong>{s.source}</strong> · {filtersLine(s.params)} · {s.error ? `NOT READ: ${s.error}` : `${s.rows} rows`} · {s.freshness}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {e.id && (
              <div style={{ marginTop: 10 }}>
                {e.wrong ? (
                  <button onClick={() => void markWrong(i, false)} style={{ fontSize: 10, fontWeight: 800, padding: '4px 8px', borderRadius: 8, border: '1px solid var(--duress)', background: 'transparent', color: 'var(--duress)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Undo2 size={10} /> MARKED WRONG · UNDO
                  </button>
                ) : (
                  <button onClick={() => void markWrong(i, true)} aria-label={`Mark the answer to "${e.question}" as wrong`} style={{ fontSize: 10, fontWeight: 800, padding: '4px 8px', borderRadius: 8, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Flag size={10} /> MARK WRONG
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
        {busy && <p role="status" style={{ fontSize: 12, color: 'var(--text-muted)' }}>Reading the database…</p>}
        <div ref={endRef} />
      </div>

      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          void ask(question);
        }}
        style={{ display: 'flex', gap: 8 }}
      >
        <input
          aria-label="Your question"
          placeholder="e.g. How many unconfirmed reports in Riyom since 6 pm?"
          value={question}
          maxLength={500}
          onChange={(ev) => setQuestion(ev.target.value)}
          style={{ flex: 1, padding: '10px 12px', borderRadius: 'var(--radius-control)', border: '1px solid var(--border)', background: 'var(--input-bg)', color: 'var(--text-primary)', fontSize: 13 }}
        />
        <button
          type="submit"
          disabled={busy || !question.trim()}
          style={{ padding: '10px 16px', borderRadius: 'var(--radius-control)', border: '1px solid var(--primary)', background: 'var(--primary-dim)', color: 'var(--primary)', fontWeight: 800, fontSize: 11, cursor: busy ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <Send size={12} /> ASK
        </button>
      </form>

      <div data-testid="ask-measure" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
        {logError
          ? `The question log could not be read: ${logError}`
          : log === null
            ? 'Reading the question log…'
            : `Last 7 days, whole desk: ${answered} question${answered === 1 ? '' : 's'} answered, ${markedWrong} marked wrong.`}
      </div>
    </div>
  );
}
