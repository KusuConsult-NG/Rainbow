// The satellite burn evidence panel. What must hold: every picture carries its
// capture date; a request posts the incident and shows what came back; a
// failure is said; and an incident with no GPS fix cannot be asked about.
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BurnScarEvidence, { captured } from './BurnScarEvidence';

const DONE = {
  id: 'e-1',
  status: 'DONE',
  summary: 'About 8 ha burned between 5 Mar 2026 and 20 Mar 2026, 2 ha of it at moderate-high or high severity; 90% of the 3 km square was clear in both images.',
  error: null,
  before_at: '2026-03-05T10:12:00Z',
  before_cloud: 3,
  after_at: '2026-03-20T10:12:00Z',
  after_cloud: 4.4,
  burned_ha: '8.00',
  by_class: { UNBURNED: 600, LOW: 4, MODERATE_LOW: 2, MODERATE_HIGH: 1, HIGH: 1 },
  clear_share: 0.9,
  created_at: '2026-03-30T12:00:00Z',
  images: { before: 'https://signed.test/b.png', after: 'https://signed.test/a.png', dnbr: 'https://signed.test/d.png' },
};

let answers: { get: { status: number; body: unknown }; post: { status: number; body: unknown } };
let posts: unknown[];

beforeEach(() => {
  answers = { get: { status: 200, body: { evidence: [] } }, post: { status: 200, body: { evidence: DONE } } };
  posts = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const a = init?.method === 'POST' ? answers.post : answers.get;
    if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(a.body), { status: a.status });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('captured', () => {
  it('says the capture time in full, in UTC', () => {
    expect(captured('2026-03-05T10:12:00Z')).toBe('5 Mar 2026, 10:12 UTC');
    expect(captured(null)).toBe('date unknown');
  });
});

describe('BurnScarEvidence', () => {
  it('says it has not been requested yet, rather than showing nothing', async () => {
    render(<BurnScarEvidence alertId="a-1" hasGps />);
    expect(await screen.findByTestId('burn-scar-none')).toBeTruthy();
  });

  it('requests evidence for the incident and shows every picture with its capture date', async () => {
    render(<BurnScarEvidence alertId="a-1" hasGps />);
    await screen.findByTestId('burn-scar-none');
    await userEvent.click(screen.getByRole('button', { name: /request evidence/i }));
    const result = await screen.findByTestId('burn-scar-result');
    expect(posts).toEqual([{ alert_id: 'a-1' }]);
    expect(result.dataset.status).toBe('DONE');
    expect(result.textContent).toContain('About 8 ha burned');
    expect(result.textContent).toContain('High 1 ha · Moderate-high 1 ha · Moderate-low 2 ha · Low 4 ha');
    expect(screen.getByAltText('Before, captured 5 Mar 2026, 10:12 UTC')).toBeTruthy();
    expect(screen.getByAltText('After, captured 20 Mar 2026, 10:12 UTC')).toBeTruthy();
    expect(result.textContent).toContain('scene 4% cloud');
    expect(result.textContent).toContain('Contains modified Copernicus Sentinel data');
    expect(screen.getByRole('button', { name: /check again/i })).toBeTruthy();
  });

  it('says why a request failed', async () => {
    answers.post = { status: 503, body: { error: 'Satellite evidence is not configured: CDSE_CLIENT_ID and CDSE_CLIENT_SECRET are not set' } };
    render(<BurnScarEvidence alertId="a-1" hasGps />);
    await screen.findByTestId('burn-scar-none');
    await userEvent.click(screen.getByRole('button', { name: /request evidence/i }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('not configured');
  });

  it('cannot be asked about an incident with no GPS fix, and says why', async () => {
    render(<BurnScarEvidence alertId="a-1" hasGps={false} />);
    await screen.findByTestId('burn-scar-none');
    const button = screen.getByRole('button', { name: /request evidence/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('burn-scar').textContent).toContain('no GPS position');
  });

  it('shows the last result for the incident when it opens', async () => {
    answers.get = { status: 200, body: { evidence: [{ ...DONE, status: 'NO_CLEAR_IMAGE', summary: 'No evidence yet: try again later.', images: { before: null, after: null, dnbr: null } }] } };
    render(<BurnScarEvidence alertId="a-1" hasGps />);
    const result = await screen.findByTestId('burn-scar-result');
    expect(result.dataset.status).toBe('NO_CLEAR_IMAGE');
    await waitFor(() => expect(result.textContent).toContain('try again later'));
  });
});
