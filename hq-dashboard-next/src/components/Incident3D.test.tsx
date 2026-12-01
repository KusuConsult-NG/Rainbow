// HQ's 3D incident view. What must hold: no GPS fix, no button; the ground
// image's capture date is printed and it is said not to be live; what could
// not be fetched is said; the slider replays events in order; unit movement
// is said to be absent; a failure is shown as a failure; the replay never
// uses who reported.
import { act, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Alert } from '@/app/dashboard/types';

// WebGL does not exist here; the canvas is replaced by a list of what it would draw.
vi.mock('next/dynamic', () => ({
  default: () =>
    function Canvas(props: { shown: { kind: string }[] }) {
      return <div data-testid="canvas">{props.shown.map((e) => e.kind).join(',')}</div>;
    },
}));

import Incident3D, { replayFor } from './Incident3D';

const ALERT = {
  id: 'a-1',
  type: 'Kidnap - Abduction',
  status: 'RESOLVED',
  latitude: 9.51,
  longitude: 9.01,
  geo_lga: 'RIYOM',
  geo_ward: 'RIYOM',
  created_at: '2026-12-01T18:00:00Z',
  reported_by: 'user-musa',
  description: 'Musa Danjuma, 08031234567',
  escalation_log: [
    { action: 'DISPATCH', at: '2026-12-01T18:12:00Z' },
    { action: 'HANDED DOWN' },
  ],
} as unknown as Alert;

const REPORTS = [
  ALERT,
  { ...ALERT, id: 'a-2', created_at: '2026-12-01T18:10:00Z', arrived_via: 'USSD', reporter_msisdn: '2348031234567' } as unknown as Alert,
];

const ROUTE = [{ latitude: 9.511, longitude: 9.011, recorded_at: '2026-12-01T18:05:00Z' }];

let reply: { status: number; body: Record<string, unknown> };

beforeEach(() => {
  reply = {
    status: 200,
    body: {
      bbox: [8.98, 9.48, 9.04, 9.54],
      terrain: { width: 2, height: 2, metres: [1, 2, 3, 4] },
      image: { dataUrl: 'data:image/png;base64,AA==', scene: { id: 'S2', datetime: '2026-11-24T10:00:00Z', cloud: 4 } },
      osm: { roads: [{ kind: 'primary', path: [[9, 9.5], [9.01, 9.51]] }], buildings: [] },
      notes: ['OpenStreetMap has more roads or buildings here than the view draws (1500 roads, 4000 buildings).'],
      built_at: '2026-12-01T20:00:00Z',
      cached: false,
      fires: [{ id: 'f1', latitude: 9.52, longitude: 9.02, observed_at: '2026-12-01T21:30:00Z', confidence: 'high', daynight: 'N' }],
      read_at: '2026-12-01T22:00:00Z',
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply.body), { status: reply.status })));
});

afterEach(() => vi.unstubAllGlobals());

async function open() {
  render(<Incident3D alert={ALERT} reports={REPORTS} route={ROUTE} />);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Open this incident in 3D' }));
}

describe('Incident3D', () => {
  it('offers nothing for an incident without a GPS fix', () => {
    render(<Incident3D alert={{ ...ALERT, latitude: null, longitude: null } as unknown as Alert} reports={[]} route={null} />);
    expect(screen.queryByRole('button', { name: 'Open this incident in 3D' })).toBeNull();
  });

  it('prints the ground image\'s capture date and says it is not live', async () => {
    await open();
    const date = await screen.findByTestId('scene-ground-date');
    expect(date).toHaveTextContent('captured 24 Nov 2026');
    expect(date).toHaveTextContent('NOT live');
    expect(date).toHaveTextContent('7 d 12 h old');
    expect(screen.getByTestId('scene-legend')).toHaveTextContent('© OpenStreetMap contributors');
    expect(screen.getByTestId('scene-legend')).toHaveTextContent('Not in the replay: unit movements');
    expect(screen.getByTestId('scene-note')).toHaveTextContent('more roads or buildings');
  });

  it('replays to the end at first, and the slider goes back in time', async () => {
    await open();
    const canvas = await screen.findByTestId('canvas');
    expect(canvas).toHaveTextContent('REPORT,ROUTE,REPORT,LOG,FIRE');
    act(() => {
      fireEvent.change(screen.getByRole('slider', { name: 'Replay time' }), { target: { value: String(Date.parse('2026-12-01T18:06:00Z')) } });
    });
    expect(screen.getByTestId('canvas')).toHaveTextContent(/^REPORT,ROUTE$/);
    expect(screen.getByTestId('scene-events')).toHaveTextContent('2 of 5 events');
  });

  it('shows a failure as a failure', async () => {
    reply = { status: 422, body: { error: 'This incident has no GPS position, so there is no ground to draw.' } };
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent('no ground to draw');
    expect(screen.queryByTestId('canvas')).toBeNull();
  });

  it('leaves out log entries with no time of their own, and an undated resolution', () => {
    const log = replayFor(ALERT, REPORTS, ROUTE, []).filter((e) => e.kind === 'LOG');
    expect(log.map((e) => e.at)).toEqual([Date.parse('2026-12-01T18:12:00Z')]);
    const resolved = replayFor({ ...ALERT, resolved_at: '2026-12-02T08:00:00Z' } as unknown as Alert, REPORTS, ROUTE, []).filter((e) => e.kind === 'LOG');
    expect(resolved.at(-1)?.at).toBe(Date.parse('2026-12-02T08:00:00Z'));
  });

  it('never puts who reported into the replay', () => {
    const text = JSON.stringify(replayFor(ALERT, REPORTS, ROUTE, []));
    for (const leak of ['Musa', '0803', '234803', 'user-musa']) expect(text).not.toContain(leak);
  });
});
