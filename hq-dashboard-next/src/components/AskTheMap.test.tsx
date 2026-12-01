// HQ's Ask-the-map panel. What must hold: an answer shows with the reads the
// server actually made, filters and freshness included; an answer with no
// read behind it is flagged; a failure is shown as a failure; an answer can
// be marked wrong and unmarked; the desk's measure (answered, marked wrong)
// is shown; examples cover English, Hausa and Pidgin.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeSupabaseStub, type SupabaseStub } from '@/test/supabase-stub';
import AskTheMap, { EXAMPLES, filtersLine } from './AskTheMap';

let db: SupabaseStub;
vi.mock('@/lib/supabase', () => ({
  get supabase() {
    return db.client;
  },
}));

let reply: { status: number; body: Record<string, unknown> };
let calls: { method: string; body: Record<string, unknown> }[];

const SOURCE = {
  tool: 'count_incidents',
  source: 'Plateau Eye incident reports',
  params: { lga: 'RIYOM', ward: null, since: '2026-12-01T17:00:00.000Z', level: 'UNCONFIRMED' },
  read_at: '2026-12-01T20:00:00.000Z',
  freshness: 'read live at 1 Dec, 21:00 WAT; newest report in this window 1 Dec, 20:31 WAT',
  rows: 4,
};

beforeEach(() => {
  db = makeSupabaseStub();
  db.setRows('ask_map_questions', [
    { id: 'q-0', asked_at: '2026-12-01T19:00:00Z', question: 'old', stop: 'end_turn', marked_wrong_at: '2026-12-01T19:05:00Z' },
    { id: 'q-9', asked_at: '2026-12-01T18:00:00Z', question: 'older', stop: 'end_turn', marked_wrong_at: null },
  ]);
  calls = [];
  reply = { status: 200, body: { id: 'q-1', answer: '1 unconfirmed incident in Riyom.', sources: [SOURCE], stop: 'end_turn' } };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method: init?.method ?? 'GET', body });
    if (init?.method === 'PATCH') return new Response(JSON.stringify({ id: body.id }), { status: 200 });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }));
});

afterEach(() => vi.unstubAllGlobals());

async function askIt(text: string) {
  const user = userEvent.setup();
  render(<AskTheMap />);
  await user.type(screen.getByLabelText('Your question'), text);
  await user.click(screen.getByRole('button', { name: /ASK$/ }));
  return user;
}

describe('AskTheMap', () => {
  it('shows the answer with each read, its filters and its freshness', async () => {
    await askIt('How many unconfirmed reports in Riyom since 6 pm?');
    expect(await screen.findByTestId('ask-answer')).toHaveTextContent('1 unconfirmed incident in Riyom.');
    const src = screen.getByTestId('ask-source');
    expect(src).toHaveTextContent('Plateau Eye incident reports');
    expect(src).toHaveTextContent('RIYOM');
    expect(src).toHaveTextContent('UNCONFIRMED');
    expect(src).toHaveTextContent('4 rows');
    expect(src).toHaveTextContent('newest report in this window');
    expect(screen.queryByTestId('ask-no-reads')).toBeNull();
    expect(calls[0]).toMatchObject({ method: 'POST', body: { question: 'How many unconfirmed reports in Riyom since 6 pm?', history: [] } });
  });

  it('flags an answer that has no database read behind it', async () => {
    reply.body = { id: 'q-2', answer: 'Probably about ten.', sources: [], stop: 'end_turn' };
    await askIt('Guess the number');
    expect(await screen.findByTestId('ask-no-reads')).toHaveTextContent('unverified');
  });

  it('shows a failure as a failure', async () => {
    reply = { status: 503, body: { error: 'Ask the map is not set up: ANTHROPIC_API_KEY is not set on the console server.' } };
    await askIt('Fires tonight?');
    expect(await screen.findByRole('alert')).toHaveTextContent('ANTHROPIC_API_KEY');
    expect(screen.queryByTestId('ask-answer')).toBeNull();
  });

  it('sends earlier exchanges with a follow-up', async () => {
    const user = await askIt('Fires in Riyom tonight?');
    await screen.findByTestId('ask-answer');
    await user.type(screen.getByLabelText('Your question'), 'And in Bokkos?');
    await user.click(screen.getByRole('button', { name: /ASK$/ }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body.history).toEqual([{ question: 'Fires in Riyom tonight?', answer: '1 unconfirmed incident in Riyom.' }]);
  });

  it('marks an answer wrong, and undoes it', async () => {
    const user = await askIt('Reports in Riyom?');
    await user.click(await screen.findByRole('button', { name: /Mark the answer to "Reports in Riyom\?" as wrong/ }));
    expect(calls.at(-1)).toEqual({ method: 'PATCH', body: { id: 'q-1', wrong: true } });
    await user.click(await screen.findByRole('button', { name: /MARKED WRONG · UNDO/ }));
    expect(calls.at(-1)).toEqual({ method: 'PATCH', body: { id: 'q-1', wrong: false } });
  });

  it('shows the desk\'s measure: questions answered and marked wrong', async () => {
    render(<AskTheMap />);
    expect(await screen.findByText(/2 questions answered, 1 marked wrong/)).toBeInTheDocument();
  });

  it('offers examples in English, Hausa and Pidgin', () => {
    expect(new Set(EXAMPLES.map((e) => e.lang))).toEqual(new Set(['English', 'Hausa', 'Pidgin']));
  });

  it('words a read\'s filters', () => {
    expect(filtersLine({ lga: 'MANGU', ward: 'GINDIRI  II', night_only: true })).toBe('GINDIRI  II, MANGU · night only');
    expect(filtersLine({})).toBe('statewide');
  });
});
