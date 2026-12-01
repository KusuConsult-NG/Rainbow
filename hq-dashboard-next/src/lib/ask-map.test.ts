// The Ask-the-map loop. What must hold: the request is Claude Opus 5.5 with
// refusal fallback, the fixed instructions and the four read-only tools; the
// time of asking travels with the question; each tool call is run and its
// read recorded; the assistant turn goes back unchanged; a refusal, a missing
// tool call or our round cap each end cleanly with what was read so far.
import { describe, expect, it } from 'vitest';
import type { BetaMessage, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';

import { makeSupabaseStub } from '@/test/supabase-stub';
import { ASK_MAP_MODEL, ASK_MAP_SYSTEM, MAX_ROUNDS, askTheMap } from './ask-map';

const NOW = Date.parse('2026-12-01T20:00:00Z');

function msg(content: unknown[], stop: string, model = ASK_MAP_MODEL): BetaMessage {
  return { id: 'm', type: 'message', role: 'assistant', model, content, stop_reason: stop } as unknown as BetaMessage;
}

function scripted(...replies: BetaMessage[]) {
  const calls: MessageCreateParamsNonStreaming[] = [];
  const create = async (p: MessageCreateParamsNonStreaming) => {
    // A snapshot: the loop keeps appending to the same array.
    calls.push({ ...p, messages: [...p.messages] });
    const next = replies.shift();
    if (!next) throw new Error('no more replies');
    return next;
  };
  return { create, calls };
}

function db() {
  const s = makeSupabaseStub();
  s.setRows('alerts', [
    { id: 'a1', type: 'Kidnap - Abduction', status: 'PENDING', created_at: new Date(NOW - 3_600_000).toISOString(), geo_lga: 'RIYOM', geo_ward: 'RIYOM', geo_pu: 'P', reported_by: 'u1', arrived_via: 'APP' },
  ]);
  return s;
}

describe('askTheMap', () => {
  it('asks Claude Opus 5.5 with fallback, the fixed instructions, read-only tools and the time of asking', async () => {
    const { create, calls } = scripted(msg([{ type: 'text', text: 'None.' }], 'end_turn'));
    await askTheMap({ create, db: db().client, question: 'Any fires in Wase?', now: NOW });
    const p = calls[0];
    expect(p).toMatchObject({
      model: 'claude-opus-5-5',
      system: ASK_MAP_SYSTEM,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(p).not.toHaveProperty('thinking');
    expect(p.tools?.map((t) => (t as { name: string }).name)).toEqual(['find_place', 'count_incidents', 'fires_from_space', 'advisories']);
    expect(JSON.stringify(p.messages.at(-1))).toContain('[Asked 1 Dec, 21:00 WAT (2026-12-01T20:00:00.000Z)]');
    expect(JSON.stringify(p.messages.at(-1))).toContain('Any fires in Wase?');
  });

  it('runs each tool call, records the read, and sends the assistant turn back unchanged', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
    const toolUse = { type: 'tool_use', id: 'tu1', name: 'count_incidents', input: { lga: 'RIYOM', since: '2026-12-01T18:00:00+01:00' } };
    const { create, calls } = scripted(
      msg([thinking, toolUse], 'tool_use'),
      msg([{ type: 'text', text: '1 incident. Source: Plateau Eye reports, read 21:00 WAT.' }], 'end_turn'),
    );
    const r = await askTheMap({ create, db: db().client, question: 'How many reports in Riyom since 6 pm?', now: NOW });
    expect(r.answer).toMatch(/^1 incident/);
    expect(r.stop).toBe('end_turn');
    expect(r.rounds).toBe(2);
    expect(r.sources).toEqual([expect.objectContaining({ tool: 'count_incidents', rows: 1, params: expect.objectContaining({ lga: 'RIYOM' }) })]);
    const second = calls[1].messages;
    expect(second.at(-2)).toEqual({ role: 'assistant', content: [thinking, toolUse] });
    const results = second.at(-1)!.content as { type: string; tool_use_id: string; content: string; is_error?: boolean }[];
    expect(results[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
    expect(results[0].is_error).toBeUndefined();
    expect(JSON.parse(results[0].content)).toMatchObject({ incidents: 1 });
  });

  it('marks a refused read as an error result for the model to report', async () => {
    const { create, calls } = scripted(
      msg([{ type: 'tool_use', id: 'tu1', name: 'count_incidents', input: { lga: 'Lagos', since: '2026-12-01T18:00:00+01:00' } }], 'tool_use'),
      msg([{ type: 'text', text: 'Lagos is not a place Rainbow knows.' }], 'end_turn'),
    );
    const r = await askTheMap({ create, db: db().client, question: 'Reports in Lagos?', now: NOW });
    const results = calls[1].messages.at(-1)!.content as { is_error?: boolean; content: string }[];
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toMatch(/unknown LGA/);
    expect(r.sources).toEqual([]);
  });

  it('carries earlier questions and answers as plain text for a follow-up', async () => {
    const { create, calls } = scripted(msg([{ type: 'text', text: 'ok' }], 'end_turn'));
    await askTheMap({
      create,
      db: db().client,
      question: 'And in Bokkos?',
      history: [{ question: 'Fires in Riyom tonight?', answer: 'Two. Source: NASA FIRMS.' }],
      now: NOW,
    });
    expect(calls[0].messages.slice(0, 2)).toEqual([
      { role: 'user', content: 'Fires in Riyom tonight?' },
      { role: 'assistant', content: 'Two. Source: NASA FIRMS.' },
    ]);
  });

  it('ends cleanly on a refusal, keeping the model that answered', async () => {
    const { create } = scripted(msg([], 'refusal', 'claude-opus-4-8'));
    const r = await askTheMap({ create, db: db().client, question: 'x', now: NOW });
    expect(r).toMatchObject({ stop: 'refusal', model: 'claude-opus-4-8' });
    expect(r.answer).toMatch(/declined/);
  });

  it(`stops after ${MAX_ROUNDS} rounds of reads`, async () => {
    const loop = Array.from({ length: MAX_ROUNDS }, (_, i) =>
      msg([{ type: 'tool_use', id: `t${i}`, name: 'find_place', input: { name: 'Riyom' } }], 'tool_use'),
    );
    const { create, calls } = scripted(...loop);
    const r = await askTheMap({ create, db: db().client, question: 'x', now: NOW });
    expect(r.stop).toBe('rounds');
    expect(calls).toHaveLength(MAX_ROUNDS);
  });
});
