import Anthropic from '@anthropic-ai/sdk';
import { NextResponse } from 'next/server';

import { askTheMap, MAX_QUESTION_CHARS, type AskResult, type Turn } from '@/lib/ask-map';
import { HQ_ROLES } from '@/lib/command-roles';
import { serverEnv } from '@/lib/env';
import { getSupabaseAdmin, getSupabaseFromCookies, requireRole } from '@/lib/supabase-server';

/**
 * "Ask the map" (intelligence layer, phase 3C).
 *
 *   POST  { question, history? }          HQ asks; the answer, the reads behind
 *                                          it, and the record's id
 *   PATCH { id, wrong: true, note? }       HQ marks an answer wrong
 *         { id, wrong: false }             or clears the mark
 *
 * HQ only, the same HQ roles the database uses. The tools read with the
 * asker's own session (row-level security as on the board); the record is
 * written by the server (`ask_map_questions`, migration 52).
 *
 * ANTHROPIC_API_KEY unset: 503, said plainly, and nothing is recorded.
 */

export const dynamic = 'force-dynamic';

/** Questions per HQ officer per window, so a stuck client cannot run up a bill. */
const ASK_LIMIT = 30;
const ASK_WINDOW_MS = 10 * 60_000;

function historyOf(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is { question: unknown; answer: unknown } => !!t && typeof t === 'object')
    .map((t) => ({ question: String(t.question ?? ''), answer: String(t.answer ?? '') }))
    .filter((t) => t.question.trim() && t.answer.trim());
}

/** Why Claude could not be reached, in words HQ can act on. Never the key. */
function apiFailure(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'The Anthropic API key was refused. Check ANTHROPIC_API_KEY.';
  if (e instanceof Anthropic.RateLimitError) return 'Claude is rate-limited right now. Try again in a minute.';
  if (e instanceof Anthropic.APIConnectionError) return 'Claude could not be reached from the console server.';
  if (e instanceof Anthropic.APIError) return `Claude returned an error (${e.status ?? 'no status'}).`;
  return `The question could not be answered: ${(e as Error)?.message ?? 'unknown error'}`;
}

export async function POST(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const apiKey = serverEnv().anthropicApiKey;
  if (!apiKey) {
    return NextResponse.json(
      { error: 'Ask the map is not set up: ANTHROPIC_API_KEY is not set on the console server.' },
      { status: 503 },
    );
  }

  let body: { question?: unknown; history?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Malformed request body' }, { status: 400 });
  }
  const question = String(body.question ?? '').trim();
  if (!question) return NextResponse.json({ error: 'Ask a question.' }, { status: 400 });
  if (question.length > MAX_QUESTION_CHARS) {
    return NextResponse.json({ error: `Keep the question under ${MAX_QUESTION_CHARS} characters.` }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { count, error: countError } = await admin
    .from('ask_map_questions')
    .select('id', { count: 'exact', head: true })
    .eq('asked_by', auth.userId)
    .gte('asked_at', new Date(Date.now() - ASK_WINDOW_MS).toISOString());
  if (countError) return NextResponse.json({ error: `The question log could not be read: ${countError.message}` }, { status: 500 });
  if ((count ?? 0) >= ASK_LIMIT) {
    return NextResponse.json({ error: `Limit reached: ${ASK_LIMIT} questions in 10 minutes. Try again shortly.` }, { status: 429 });
  }

  const started = Date.now();
  const client = new Anthropic({ apiKey });
  const db = await getSupabaseFromCookies();
  let result: AskResult;
  let failure: string | null = null;
  try {
    result = await askTheMap({
      create: (params) => client.beta.messages.create(params),
      db,
      question,
      history: historyOf(body.history),
      now: started,
    });
  } catch (e) {
    failure = apiFailure(e);
    result = { answer: '', sources: [], stop: 'error', model: '', rounds: 0 };
  }

  const { data: saved, error: saveError } = await admin
    .from('ask_map_questions')
    .insert({
      asked_by: auth.userId,
      asked_at: new Date(started).toISOString(),
      question,
      answer: result.answer,
      sources: result.sources,
      stop: result.stop,
      model: result.model || null,
      rounds: result.rounds,
      answered_ms: Date.now() - started,
      error: failure,
    })
    .select('id, asked_at')
    .single();

  if (failure) return NextResponse.json({ error: failure, id: saved?.id ?? null }, { status: 502 });
  return NextResponse.json({
    id: saved?.id ?? null,
    asked_at: saved?.asked_at ?? new Date(started).toISOString(),
    answer: result.answer,
    sources: result.sources,
    stop: result.stop,
    model: result.model,
    ...(saveError ? { warning: `The answer was not recorded: ${saveError.message}` } : {}),
  });
}

export async function PATCH(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  let body: { id?: unknown; wrong?: unknown; note?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Malformed request body' }, { status: 400 });
  }
  const id = String(body.id ?? '');
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  if (typeof body.wrong !== 'boolean') return NextResponse.json({ error: 'wrong must be true or false' }, { status: 400 });
  const note = String(body.note ?? '').trim().slice(0, 500);

  const change = body.wrong
    ? { marked_wrong_at: new Date().toISOString(), marked_wrong_by: auth.userId, wrong_note: note || null }
    : { marked_wrong_at: null, marked_wrong_by: null, wrong_note: null };
  const { data, error } = await getSupabaseAdmin()
    .from('ask_map_questions')
    .update(change)
    .eq('id', id)
    .select('id, marked_wrong_at, wrong_note')
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: 'No such question' }, { status: 404 });
  return NextResponse.json(data);
}
