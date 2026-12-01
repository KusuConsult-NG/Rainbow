// The fire advisories board. What must hold: an advisory shows its place, its
// reason and the ward's history; a review is written in the signed-in
// officer's name, with the note, and the board is re-read; a failed read is
// said, never shown as an empty board; and with no baseline the board says
// the check is not running rather than "all quiet".
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { makeSupabaseStub, type SupabaseStub } from '@/test/supabase-stub';
import FireAdvisories, { advisoriesFeed, historyLine, type Advisory } from './FireAdvisories';

let db: SupabaseStub;

vi.mock('@/lib/supabase', () => ({
  get supabase() {
    return db.client;
  },
}));

const OPEN: Advisory = {
  id: 'adv-1',
  rule: 'RARE',
  geo_lga: 'MANGU',
  geo_ward: 'GINDIRI  II',
  night_of: '2026-12-01',
  fire_cells: 3,
  first_seen_at: '2026-12-02T00:30:00Z',
  last_seen_at: '2026-12-02T02:10:00Z',
  latitude: 9.51,
  longitude: 9.0,
  headline: '3 night fire cells in GINDIRI  II (MANGU) on the night of 1 Dec. In 2019–2025 this ward had no night fires at this time of year.',
  evidence: { years: [2024, 2025], history: [0, 0] },
  status: 'NEW',
  reviewed_at: null,
  review_note: null,
};

const RUN_OK = { feed: 'FIRE_ADVISORIES', ran_at: new Date().toISOString(), ok: true, error: null };

describe('advisoriesFeed', () => {
  it('reads the newest run, and the newest good one, from the advisory step’s runs', () => {
    const f = advisoriesFeed(
      [
        { ran_at: '2026-12-02T09:30:00Z', ok: false, error: 'no fire baseline yet' },
        { ran_at: '2026-12-02T09:00:00Z', ok: true, error: null },
      ],
      null,
    );
    expect(f.lastRunAt).toBe(Date.parse('2026-12-02T09:30:00Z'));
    expect(f.lastOkAt).toBe(Date.parse('2026-12-02T09:00:00Z'));
    expect(f.lastError).toBe('no fire baseline yet');
  });
});

describe('historyLine', () => {
  it('pairs each year with its count, and gives nothing for a mismatched record', () => {
    expect(historyLine({ years: [2024, 2025], history: [0, 2] })).toBe('2024 0 · 2025 2');
    expect(historyLine({ years: [2024], history: [0, 2] })).toBeNull();
    expect(historyLine(null)).toBeNull();
  });
});

describe('FireAdvisories', () => {
  beforeEach(() => {
    db = makeSupabaseStub();
    db.setRows('intel_advisories', [OPEN]);
    db.setRows('intel_ingest_runs', [RUN_OK]);
  });

  it('shows an open advisory with its place, reason, history and position', async () => {
    render(<FireAdvisories />);
    const card = await screen.findByTestId('advisory');
    expect(card.textContent).toContain('GINDIRI  II · MANGU');
    expect(card.textContent).toContain('NO NIGHT FIRES HERE BEFORE');
    expect(card.textContent).toContain('2024 0 · 2025 0');
    expect(card.textContent).toContain('9.5100°N, 9.0000°E');
    expect(screen.getByTestId('advisories-freshness').dataset.state).toBe('LIVE');
  });

  it('records an acknowledgement in the signed-in officer’s name, with the note, and re-reads', async () => {
    const onOpenCount = vi.fn();
    render(<FireAdvisories onOpenCount={onOpenCount} />);
    await screen.findByTestId('advisory');
    await waitFor(() => expect(onOpenCount).toHaveBeenCalledWith(1));
    await userEvent.type(screen.getByLabelText(/Note on the GINDIRI\s+II advisory/), 'Patrol sent');
    const before = db.selectCount('intel_advisories');
    await userEvent.click(screen.getByRole('button', { name: /acknowledge/i }));
    await waitFor(() => expect(db.updates).toHaveLength(1));
    const u = db.updates[0];
    expect(u.table).toBe('intel_advisories');
    expect(u.eq).toEqual(['id', 'adv-1']);
    expect(u.values).toMatchObject({ status: 'ACKNOWLEDGED', reviewed_by: 'stub-user', review_note: 'Patrol sent' });
    expect(typeof u.values.reviewed_at).toBe('string');
    await waitFor(() => expect(db.selectCount('intel_advisories')).toBeGreaterThan(before));
  });

  it('dismisses without a note as a null note, not an empty string', async () => {
    render(<FireAdvisories />);
    await screen.findByTestId('advisory');
    await userEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(db.updates).toHaveLength(1));
    expect(db.updates[0].values).toMatchObject({ status: 'DISMISSED', review_note: null });
  });

  it('says when a review was not saved', async () => {
    db.setUpdateError('intel_advisories', { message: 'permission denied' });
    render(<FireAdvisories />);
    await screen.findByTestId('advisory');
    await userEvent.click(screen.getByRole('button', { name: /acknowledge/i }));
    expect(await screen.findByText(/Your review was not saved: permission denied/)).toBeTruthy();
  });

  it('says a failed read is unknown, not empty', async () => {
    db.setError('intel_advisories', { message: 'permission denied' });
    render(<FireAdvisories />);
    expect(await screen.findByText(/Treat it as unknown, not as empty/)).toBeTruthy();
    expect(screen.queryByTestId('advisories-empty')).toBeNull();
  });

  it('with no baseline, says the check is not running rather than "all quiet"', async () => {
    db.setRows('intel_advisories', []);
    db.setRows('intel_ingest_runs', [{ feed: 'FIRE_ADVISORIES', ran_at: new Date().toISOString(), ok: false, error: 'no fire baseline yet: run `npm run fire-baseline` once' }]);
    render(<FireAdvisories />);
    const empty = await screen.findByTestId('advisories-empty');
    expect(empty.textContent).toContain('the check is not running');
    const fresh = screen.getByTestId('advisories-freshness');
    expect(fresh.dataset.state).toBe('DOWN');
    expect(fresh.textContent).toContain('no fire baseline yet');
  });

  it('shows a ward gone quiet with its counts, and says its place is the ward centre, not a phone', async () => {
    db.setRows('intel_advisories', [
      {
        ...OPEN,
        id: 'adv-q',
        kind: 'WARD_SILENCE',
        rule: 'SILENCE',
        fire_cells: null,
        headline: '4 of the usual 30 phones in GINDIRI  II (MANGU) checked in at 02:00 WAT.',
        evidence: { usual: 30, phones_now: 4, history: [30, 29, 31, 30, 28, 30] },
      },
    ]);
    db.setRows('intel_ingest_runs', [RUN_OK, { ...RUN_OK, feed: 'WARD_CHECK_INS' }]);
    render(<FireAdvisories />);
    const card = await screen.findByTestId('advisory');
    expect(card.textContent).toContain('WARD GONE QUIET');
    expect(card.textContent).toContain('30 · 29 · 31 · 30 · 28 · 30 → now 4');
    expect(card.textContent).toContain('no phone’s position is known');
    expect(screen.getByTestId('silence-freshness').dataset.state).toBe('LIVE');
  });

  it('says which check is not running when the quiet-ward check has never run', async () => {
    db.setRows('intel_advisories', []);
    render(<FireAdvisories />);
    const empty = await screen.findByTestId('advisories-empty');
    expect(empty.textContent).toContain('not running for quiet wards');
    expect(empty.textContent).not.toContain('night fires or');
  });

  it('lists reviewed advisories apart from the open ones', async () => {
    db.setRows('intel_advisories', [
      { ...OPEN, id: 'adv-2', status: 'ACKNOWLEDGED', reviewed_at: '2026-12-02T08:00:00Z', review_note: 'Farm burn confirmed by DPO' },
    ]);
    render(<FireAdvisories />);
    const row = await screen.findByTestId('advisory-reviewed');
    expect(row.textContent).toContain('ACKNOWLEDGED');
    expect(row.textContent).toContain('Farm burn confirmed by DPO');
    expect(screen.queryByTestId('advisory')).toBeNull();
  });
});
