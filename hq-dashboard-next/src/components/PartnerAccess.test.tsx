// HQ's partner-API screen. What must hold: a new key is shown once, after it
// is issued; revoking calls the route for that key; the query log is shown
// with refusals marked; and an empty list says no system can read the picture.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeSupabaseStub, type SupabaseStub } from '@/test/supabase-stub';
import PartnerAccess from './PartnerAccess';

let db: SupabaseStub;
vi.mock('@/lib/supabase', () => ({
  get supabase() {
    return db.client;
  },
}));

const KEY = {
  id: 'k-1',
  agency: 'POLICE',
  label: 'CP office system',
  key_prefix: 'rbw_police_A',
  created_at: '2026-12-01T09:00:00Z',
  revoked_at: null,
  last_used_at: '2026-12-01T10:00:00Z',
};

let keys: unknown[];
let calls: { method: string; url: string; body?: unknown }[];

beforeEach(() => {
  db = makeSupabaseStub();
  db.setRows('partner_api_queries', [
    { id: 2, agency: 'POLICE', query: 'picture', outcome: 'OK', rows_out: 12, at: '2026-12-01T10:00:00Z' },
    { id: 1, agency: null, query: 'incidents', outcome: 'BAD_KEY', rows_out: 0, at: '2026-12-01T09:30:00Z' },
  ]);
  keys = [KEY];
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'POST') return new Response(JSON.stringify({ key: 'rbw_army_newsecretkey', record: {} }));
    if (method === 'DELETE') return new Response(JSON.stringify({ revoked: 'k-1' }));
    return new Response(JSON.stringify({ keys }));
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('PartnerAccess', () => {
  it('lists the keys and the query log, refusals marked', async () => {
    render(<PartnerAccess />);
    expect((await screen.findByTestId('key-row')).textContent).toContain('rbw_police_A…');
    const rows = await screen.findAllByTestId('query-row');
    expect(rows[0].textContent).toContain('OK');
    expect(rows[1].textContent).toContain('BAD_KEY');
    expect(rows[1].textContent).toContain('unknown key');
  });

  it('issues a key for the chosen agency and shows it once', async () => {
    render(<PartnerAccess />);
    await screen.findByTestId('key-row');
    await userEvent.selectOptions(screen.getByLabelText('Agency'), 'ARMY');
    await userEvent.type(screen.getByLabelText('What system the key is for'), '3 Div ops room');
    await userEvent.click(screen.getByRole('button', { name: /issue key/i }));
    const issued = await screen.findByTestId('issued-key');
    expect(issued.textContent).toContain('rbw_army_newsecretkey');
    expect(issued.textContent).toContain('it will not be shown again');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ agency: 'ARMY', label: '3 Div ops room' });
  });

  it('revokes the key it is asked to', async () => {
    render(<PartnerAccess />);
    await screen.findByTestId('key-row');
    await userEvent.click(screen.getByRole('button', { name: 'Revoke the POLICE key for CP office system' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('id=k-1'))).toBe(true));
  });

  it('says plainly when no key has been issued', async () => {
    keys = [];
    render(<PartnerAccess />);
    expect((await screen.findByTestId('no-keys')).textContent).toContain('No partner system can read the picture');
  });
});
