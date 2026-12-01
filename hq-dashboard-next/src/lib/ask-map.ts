/**
 * "Ask the map": a commander's question, answered only from Rainbow's data.
 *
 * Intelligence layer, phase 3C. A commander at HQ asks, in English, Hausa or
 * Nigerian Pidgin, "how many unconfirmed reports in Riyom since 6 pm?" or
 * "show fires near Bokkos tonight". Claude reads the database through the
 * tools in lib/ask-map-tools.ts (read-only, with the asker's own session) and
 * answers in the language of the question, citing each source and its age.
 *
 * The rules that make it trustworthy, and where each is enforced:
 *
 *   * Numbers only from a tool result. The instructions below say so, and the
 *     console shows the reads actually made (`sources`) under the answer,
 *     whatever the answer says. An answer with no read behind it is marked.
 *   * Refuse to guess: a place it does not know, a window it cannot read, a
 *     question outside the data (who did it, what will happen) is answered
 *     with what is not known and why.
 *   * Places, never people or groups (the plan's first guardrail): no tool
 *     returns who reported, and the instructions forbid profiling by
 *     ethnicity, religion, occupation or tribe.
 *   * A person decides: it describes, it does not order dispatch or arrests.
 *
 * The model: Claude Opus 5.5, with server-side refusal fallback on. Effort
 * `medium`: these are lookups, not research, and a commander is waiting.
 * At most MAX_ROUNDS reads per question.
 */

import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaToolResultBlockParam,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ASK_MAP_TOOLS, runAskMapTool, watTime, type SourceNote } from './ask-map-tools';

export const ASK_MAP_MODEL = 'claude-opus-5-5';
export const MAX_ROUNDS = 6;
export const MAX_QUESTION_CHARS = 500;
/** Earlier questions and answers sent with a follow-up. */
export const HISTORY_TURNS = 4;

export const ASK_MAP_SYSTEM = `You are "Ask the map", the question desk of Plateau Eye, the emergency-reporting and command system for Plateau State, Nigeria. The people asking are commanders at HQ, which is staffed around the clock. They ask about incidents reported by citizens, fires seen from space and HQ's intelligence advisories.

How you answer:
1. Answer ONLY from the results of your tools. Every number, place and time in your answer must come from a tool result in this conversation. Never estimate, extrapolate or fill a gap from general knowledge.
2. Cite each source and its age in the answer, in a short line, e.g. "Source: Plateau Eye reports, read 1 Dec 18:42 WAT; newest report 18:31." or "Source: NASA FIRMS, last fetched 25 minutes ago." Use the freshness the tool gives; if a feed is failing or stale, say that first.
3. If you cannot answer, say what is missing and why: a place Plateau Eye does not know (do not substitute another), a window too far back, a read that failed, or a question the data cannot answer (who is responsible, what will happen next, anything about a person or a group). A short honest "not known" is the right answer then.
4. Before filtering by a place, call find_place. If the name is ambiguous, ask which one was meant, listing the options.
5. Turn relative times ("since 6 pm", "tonight", "yesterday", "this week") into exact times from the time given with the question, in Nigerian time (WAT, UTC+01:00). "Tonight" means from 18:00 today, or from 18:00 yesterday if it is now before 06:00. Say the window you used.
6. Words: "unconfirmed" means corroboration level UNCONFIRMED (one independent source); "confirmed" or "corroborated" means CORROBORATED or STRONG. "Open" means not resolved or cancelled. An advisory is a warning for HQ to review, never a confirmed event; say so when you report one. Most dry-season fires are farm burning; a fire is not an attack unless reports say so.
7. Places, never people or groups. Never describe, infer or speculate about the ethnicity, religion, tribe, occupation or identity of anyone involved, even if asked. You describe; you never order dispatch, arrests or public warnings. Those are HQ's decisions.
8. Reply in the language of the question: English, Hausa or Nigerian Pidgin. Keep place names, category names and times as the tools give them. If you are unsure of a Hausa or Pidgin word, use the English term in brackets.
9. Be brief: lead with the direct answer (the number, or "none"), then at most a few lines of breakdown, then the source line. Plain text; short lists are fine.`;

export interface Turn {
  question: string;
  answer: string;
}

export interface AskResult {
  answer: string;
  /** Every database read made for this answer, in order. */
  sources: SourceNote[];
  /** Why the model stopped: end_turn, refusal, max_tokens, or rounds (our cap). */
  stop: string;
  /** The model that wrote the final answer (a refusal fallback may change it). */
  model: string;
  rounds: number;
}

export type CreateMessage = (params: MessageCreateParamsNonStreaming) => Promise<BetaMessage>;

function textOf(content: BetaContentBlock[]): string {
  return content
    .filter((b): b is Extract<BetaContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

/** The question as the model receives it: the time it was asked, then the words. */
export function framedQuestion(question: string, now: number): BetaTextBlockParam[] {
  return [
    { type: 'text', text: `[Asked ${watTime(now)} (${new Date(now).toISOString()})]` },
    { type: 'text', text: question },
  ];
}

export async function askTheMap(opts: {
  create: CreateMessage;
  db: SupabaseClient;
  question: string;
  history?: Turn[];
  now?: number;
}): Promise<AskResult> {
  const now = opts.now ?? Date.now();
  const messages: BetaMessageParam[] = [];
  // Earlier turns as plain text: a follow-up ("and in Bokkos?") needs them,
  // and their numbers were cited then, so they are not re-read.
  for (const t of (opts.history ?? []).slice(-HISTORY_TURNS)) {
    messages.push({ role: 'user', content: t.question.slice(0, MAX_QUESTION_CHARS) });
    messages.push({ role: 'assistant', content: t.answer.slice(0, 4000) || '(no answer)' });
  }
  messages.push({ role: 'user', content: framedQuestion(opts.question, now) });

  const sources: SourceNote[] = [];
  let model: string = ASK_MAP_MODEL;

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const response = await opts.create({
      model: ASK_MAP_MODEL,
      max_tokens: 16000,
      system: ASK_MAP_SYSTEM,
      tools: ASK_MAP_TOOLS,
      messages,
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    model = response.model ?? model;

    if (response.stop_reason === 'refusal') {
      return {
        answer: textOf(response.content) || 'This question was declined. Ask it another way, or read the board directly.',
        sources,
        stop: 'refusal',
        model,
        rounds: round,
      };
    }
    if (response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content });
      continue;
    }

    const calls = response.content.filter(
      (b): b is Extract<BetaContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
    );
    if (response.stop_reason !== 'tool_use' || calls.length === 0) {
      return {
        answer: textOf(response.content) || 'No answer was written.',
        sources,
        stop: response.stop_reason ?? 'unknown',
        model,
        rounds: round,
      };
    }

    // The assistant turn goes back unchanged, thinking blocks included.
    messages.push({ role: 'assistant', content: response.content });
    const results: BetaToolResultBlockParam[] = [];
    for (const call of calls) {
      const out = await runAskMapTool(opts.db, call.name, call.input, now);
      if (out.note) sources.push(out.note);
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: JSON.stringify(out.result),
        ...(out.isError ? { is_error: true } : {}),
      });
    }
    messages.push({ role: 'user', content: results });
  }

  return {
    answer: `This question needed more than ${MAX_ROUNDS} reads and was stopped. Ask about one place or one kind of data at a time.`,
    sources,
    stop: 'rounds',
    model,
    rounds: MAX_ROUNDS,
  };
}
