/**
 * The read-only questions "Ask the map" can put to the database.
 *
 * Intelligence layer, phase 3C. The assistant (lib/ask-map.ts) answers a
 * commander only from what these tools return. Each one reads with the
 * ASKER's own session, so row-level security applies exactly as it does on
 * the board: the assistant can never see more than the person asking.
 *
 * ## What leaves Rainbow
 *
 * Tool results go to the model provider to be read. So they carry only what a
 * count needs: category, status, severity, LGA, ward, times and the
 * corroboration level, which is worked out here with the same rules the board
 * uses (lib/corroboration.ts). Never who reported, their number, what they
 * wrote, or where a report's phone was: a report's position is a person's
 * position. Fires seen from space are public, so their points are given
 * (rounded to about 100 m).
 *
 * ## Freshness
 *
 * Every result says when it was read and how old its feed is, so an answer
 * can cite both ("Rainbow reports, read 18:42; newest report 18:31"; "NASA
 * FIRMS, last fetched 25 minutes ago"). The route also records each call, so
 * the console lists the sources under the answer whatever the model writes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';

import type { Alert } from '@/app/dashboard/types';
import { clusterAlerts } from './alert-display';
import { categoryOf } from './alert-category';
import { withCorroboration, type CorroborationLevel } from './corroboration';
import { FIRE_AFTER_H, FIRE_BEFORE_H, type FireRow } from './fire-corroboration';
import { geoKey } from './geo-key';
import { allLgas, lookupPlace, wardsOf } from './ask-map-places';

/** How far back a question may reach. */
export const MAX_LOOKBACK_DAYS = 31;
/** Rows read per question before the answer says it is incomplete. */
export const ALERT_READ_CAP = 3000;
export const FIRE_READ_CAP = 5000;
/** Incidents and fires listed one by one in a result; the rest are counted. */
export const LISTED = 25;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** One database read behind an answer, for the console to list under it. */
export interface SourceNote {
  tool: string;
  /** What was read, in words: "Rainbow incident reports". */
  source: string;
  /** The question as asked of the database, after validation. */
  params: Record<string, unknown>;
  read_at: string;
  /** How fresh the feed is, in words, or why it could not be read. */
  freshness: string;
  rows: number;
  error?: string;
}

export interface ToolOutcome {
  /** What the model reads. */
  result: Record<string, unknown>;
  /** What the console shows. Null for the place lookup, which reads no data. */
  note: SourceNote | null;
  isError: boolean;
}

// ── Tool definitions ────────────────────────────────────────────────────────

const PLACE_PROPS = {
  lga: {
    type: 'string',
    description:
      'Local government area, exactly as find_place returned it (e.g. "RIYOM"). Omit for the whole state.',
  },
  ward: {
    type: 'string',
    description: 'Ward within that LGA, exactly as find_place returned it. Omit for the whole LGA.',
  },
} as const;

const WINDOW_PROPS = {
  since: {
    type: 'string',
    description: `Start of the window, ISO 8601 with offset (Nigeria is +01:00), e.g. "2026-12-01T18:00:00+01:00". At most ${MAX_LOOKBACK_DAYS} days ago.`,
  },
  until: {
    type: 'string',
    description: 'End of the window, ISO 8601 with offset. Omit for now.',
  },
} as const;

export const ASK_MAP_TOOLS: BetaTool[] = [
  {
    name: 'find_place',
    description:
      'Turns a place name a commander used (an LGA or a ward in Plateau State, any spelling, "Gindiri 2" or "Gindiri II") into the exact names the database stores. Call it before filtering by a place. A name it does not know returns suggestions; if none fits, tell the commander the place is not known rather than guessing another.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The place name as the commander wrote it.' },
        lga: { type: 'string', description: 'Restrict to wards of this LGA, when the commander named one.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'count_incidents',
    description:
      'Counts incidents reported to Plateau Eye in a time window, statewide or in one LGA or ward, with how well each is corroborated (UNCONFIRMED = one independent source; CORROBORATED = two or more; STRONG = three or more over two or more channels), their categories and statuses. Duplicate reports of one event are folded into one incident exactly as on the HQ board. Returns totals, breakdowns and up to 25 incidents (category, status, ward, time, corroboration), never who reported or what they wrote.',
    input_schema: {
      type: 'object',
      properties: {
        ...PLACE_PROPS,
        ...WINDOW_PROPS,
        category: {
          type: 'string',
          description: 'Only this reporting category, e.g. "KIDNAP", "COMMUNITY ATTACK", "FIRE". Omit for all.',
        },
        level: {
          type: 'string',
          enum: ['UNCONFIRMED', 'CORROBORATED', 'STRONG'],
          description: 'Only incidents at this corroboration level. Omit for all.',
        },
        open_only: {
          type: 'boolean',
          description: 'Only incidents not yet resolved or cancelled.',
        },
      },
      required: ['since'],
      additionalProperties: false,
    },
  },
  {
    name: 'fires_from_space',
    description:
      'Fire detections from NASA FIRMS (VIIRS satellites, about 375 m pixels) over Plateau in a time window, statewide or in one LGA or ward. A detection arrives about 3 hours after the satellite pass, and most dry-season fires are farm burning. Returns counts (night and day), the wards with most detections, up to 25 detections with time and position, and when the feed was last fetched.',
    input_schema: {
      type: 'object',
      properties: {
        ...PLACE_PROPS,
        ...WINDOW_PROPS,
        night_only: { type: 'boolean', description: 'Only night-time detections.' },
      },
      required: ['since'],
      additionalProperties: false,
    },
  },
  {
    name: 'advisories',
    description:
      "HQ's intelligence advisories in a time window: unusual night fires (UNUSUAL_NIGHT_FIRE) and wards gone quiet (WARD_SILENCE), with their place, headline and whether HQ has reviewed them. Advisories are warnings for HQ to review, never confirmed events. Also says when each check last ran.",
    input_schema: {
      type: 'object',
      properties: {
        ...PLACE_PROPS,
        ...WINDOW_PROPS,
        kind: { type: 'string', enum: ['UNUSUAL_NIGHT_FIRE', 'WARD_SILENCE'], description: 'Only this kind.' },
      },
      required: ['since'],
      additionalProperties: false,
    },
  },
];

// ── Input checking ──────────────────────────────────────────────────────────

class BadInput extends Error {}

function str(input: Record<string, unknown>, key: string): string | null {
  const v = input[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new BadInput(`${key} must be a string`);
  return v.trim() || null;
}

function bool(input: Record<string, unknown>, key: string): boolean {
  const v = input[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new BadInput(`${key} must be true or false`);
  return v;
}

function windowOf(input: Record<string, unknown>, now: number): { since: number; until: number } {
  const sinceRaw = str(input, 'since');
  if (!sinceRaw) throw new BadInput('since is required');
  const since = Date.parse(sinceRaw);
  const untilRaw = str(input, 'until');
  const until = untilRaw ? Date.parse(untilRaw) : now;
  if (!Number.isFinite(since)) throw new BadInput(`since is not a time: ${sinceRaw}`);
  if (!Number.isFinite(until)) throw new BadInput(`until is not a time: ${untilRaw}`);
  if (since < now - MAX_LOOKBACK_DAYS * DAY) throw new BadInput(`since may reach back at most ${MAX_LOOKBACK_DAYS} days`);
  if (since > now) throw new BadInput('since is in the future');
  if (until <= since) throw new BadInput('until must be after since');
  return { since, until: Math.min(until, now) };
}

/** The LGA and ward, checked against the gazetteer. */
function placeOf(input: Record<string, unknown>): { lga: string | null; ward: string | null } {
  const lga = str(input, 'lga');
  const ward = str(input, 'ward');
  if (ward && !lga) throw new BadInput('a ward needs its lga (use find_place)');
  if (lga && !allLgas().some((l) => geoKey(l) === geoKey(lga))) {
    throw new BadInput(`unknown LGA "${lga}" (use find_place)`);
  }
  if (lga && ward && !wardsOf(lga).some((w) => geoKey(w) === geoKey(ward))) {
    throw new BadInput(`no ward "${ward}" in ${lga} (use find_place)`);
  }
  return { lga, ward };
}

function inPlace(row: { geo_lga?: string | null; geo_ward?: string | null }, place: { lga: string | null; ward: string | null }) {
  if (place.lga && geoKey(row.geo_lga) !== geoKey(place.lga)) return false;
  if (place.ward && geoKey(row.geo_ward) !== geoKey(place.ward)) return false;
  return true;
}

// ── Wording ─────────────────────────────────────────────────────────────────

const WAT = 'Africa/Lagos';

/** "1 Dec 18:42 WAT". */
export function watTime(ms: number): string {
  return `${new Date(ms).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: WAT,
  })} WAT`;
}

/** "25 minutes ago", "3 hours ago". */
export function agoText(ms: number, now: number): string {
  const m = Math.max(0, Math.round((now - ms) / 60_000));
  if (m < 1) return 'just now';
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

interface RunRow {
  ran_at: string;
  ok: boolean;
  error: string | null;
}

/** When a feed last ran and last succeeded, in words. */
async function feedFreshness(db: SupabaseClient, feed: string, label: string, now: number): Promise<string> {
  const { data, error } = await db
    .from('intel_ingest_runs')
    .select('ran_at, ok, error')
    .eq('feed', feed)
    .order('ran_at', { ascending: false })
    .limit(20);
  if (error) return `${label}: its run log could not be read (${error.message})`;
  const rows = (data ?? []) as RunRow[];
  const lastOk = rows.find((r) => r.ok);
  if (!rows.length) return `${label}: has never run`;
  if (!lastOk) return `${label}: every recent run FAILED (last ${agoText(Date.parse(rows[0].ran_at), now)})`;
  const failing = rows[0].ok ? '' : `; the latest run, ${agoText(Date.parse(rows[0].ran_at), now)}, FAILED`;
  return `${label}: last good run ${agoText(Date.parse(lastOk.ran_at), now)} (${watTime(Date.parse(lastOk.ran_at))})${failing}`;
}

// ── The tools ───────────────────────────────────────────────────────────────

const ALERT_COLUMNS =
  'id, type, status, severity, created_at, geo_lga, geo_ward, geo_pu, latitude, longitude, reported_by, description, arrived_via, reporter_msisdn, ussd_confirmed_at';

const FIRE_COLUMNS = 'id, latitude, longitude, observed_at, confidence, daynight, frp_mw, satellite, geo_lga, geo_ward';

function tally(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

async function countIncidents(db: SupabaseClient, input: Record<string, unknown>, now: number): Promise<ToolOutcome> {
  const place = placeOf(input);
  const { since, until } = windowOf(input, now);
  const category = str(input, 'category')?.toUpperCase() ?? null;
  const levelRaw = str(input, 'level');
  if (levelRaw && !['UNCONFIRMED', 'CORROBORATED', 'STRONG'].includes(levelRaw)) throw new BadInput(`unknown level ${levelRaw}`);
  const level = levelRaw as CorroborationLevel | null;
  const openOnly = bool(input, 'open_only');
  const params = { ...place, since: new Date(since).toISOString(), until: new Date(until).toISOString(), category, level, open_only: openOnly };
  const readAt = now;

  const [alerts, fires] = await Promise.all([
    db
      .from('alerts')
      .select(ALERT_COLUMNS)
      .gte('created_at', new Date(since).toISOString())
      .lte('created_at', new Date(until).toISOString())
      .order('created_at', { ascending: false })
      .limit(ALERT_READ_CAP),
    db
      .from('fire_detections')
      .select(FIRE_COLUMNS)
      .gte('observed_at', new Date(since - FIRE_BEFORE_H * HOUR).toISOString())
      .lte('observed_at', new Date(until + FIRE_AFTER_H * HOUR).toISOString())
      .limit(FIRE_READ_CAP),
  ]);
  if (alerts.error) {
    const note: SourceNote = {
      tool: 'count_incidents',
      source: 'Plateau Eye incident reports',
      params,
      read_at: new Date(readAt).toISOString(),
      freshness: 'NOT READ',
      rows: 0,
      error: alerts.error.message,
    };
    return { result: { error: `The incident reports could not be read: ${alerts.error.message}. Say so; do not estimate.` }, note, isError: true };
  }

  const raw = ((alerts.data ?? []) as Alert[]).filter((a) => inPlace(a, place));
  const truncated = (alerts.data ?? []).length >= ALERT_READ_CAP;
  const cards = withCorroboration(clusterAlerts(raw, true), raw, fires.error ? [] : ((fires.data ?? []) as FireRow[]));
  const picked = cards.filter((c) => {
    if (category && categoryOf(c).toUpperCase() !== category) return false;
    if (level && c.corroboration?.level !== level) return false;
    if (openOnly && (c.status === 'RESOLVED' || c.status === 'CANCELLED')) return false;
    return true;
  });
  const newest = raw.reduce((m, a) => Math.max(m, Date.parse(a.created_at ?? '') || 0), 0);
  const freshness = `read live at ${watTime(readAt)}; ${newest ? `newest report in this window ${watTime(newest)}` : 'no reports in this window'}${fires.error ? '; fires could not be read, so satellite corroboration is missing' : ''}`;

  const note: SourceNote = {
    tool: 'count_incidents',
    source: 'Plateau Eye incident reports',
    params,
    read_at: new Date(readAt).toISOString(),
    freshness,
    rows: raw.length,
  };
  return {
    isError: false,
    note,
    result: {
      source: 'Plateau Eye incident reports (app, Guardian, SMS, USSD, mesh), duplicates folded as on the HQ board',
      read_at: watTime(readAt),
      freshness,
      window: { since: watTime(since), until: watTime(until) },
      place: place.ward ? `${place.ward}, ${place.lga}` : place.lga ?? 'all of Plateau State',
      ...(truncated ? { incomplete: `Only the newest ${ALERT_READ_CAP} reports were read; counts may be low. Say so.` } : {}),
      incidents: picked.length,
      reports_behind_them: picked.reduce((n, c) => n + (c.member_ids?.length ?? 1), 0),
      by_corroboration: tally(picked.map((c) => c.corroboration?.level ?? 'UNCONFIRMED')),
      by_category: tally(picked.map((c) => categoryOf(c))),
      by_status: tally(picked.map((c) => c.status)),
      by_lga: place.lga ? undefined : tally(picked.map((c) => c.geo_lga || 'UNKNOWN LGA')),
      listed: picked.slice(0, LISTED).map((c) => ({
        ref: c.id.slice(0, 8),
        category: categoryOf(c),
        status: c.status,
        severity: c.severity ?? null,
        lga: c.geo_lga ?? null,
        ward: c.geo_ward ?? null,
        first_report: c.created_at ? watTime(Date.parse(c.created_at)) : null,
        corroboration: c.corroboration?.level ?? 'UNCONFIRMED',
        independent_sources: c.corroboration?.sources ?? 1,
        channels: c.corroboration?.channels ?? [],
        reports: c.member_ids?.length ?? 1,
      })),
      not_listed: Math.max(0, picked.length - LISTED),
    },
  };
}

async function firesFromSpace(db: SupabaseClient, input: Record<string, unknown>, now: number): Promise<ToolOutcome> {
  const place = placeOf(input);
  const { since, until } = windowOf(input, now);
  const nightOnly = bool(input, 'night_only');
  const params = { ...place, since: new Date(since).toISOString(), until: new Date(until).toISOString(), night_only: nightOnly };

  const [det, freshness] = await Promise.all([
    db
      .from('fire_detections')
      .select(FIRE_COLUMNS)
      .gte('observed_at', new Date(since).toISOString())
      .lte('observed_at', new Date(until).toISOString())
      .order('observed_at', { ascending: false })
      .limit(FIRE_READ_CAP),
    feedFreshness(db, 'FIRMS', 'NASA FIRMS fetch', now),
  ]);
  if (det.error) {
    const note: SourceNote = {
      tool: 'fires_from_space',
      source: 'NASA FIRMS fire detections',
      params,
      read_at: new Date(now).toISOString(),
      freshness,
      rows: 0,
      error: det.error.message,
    };
    return { result: { error: `Fire detections could not be read: ${det.error.message}. Say so; do not estimate.`, freshness }, note, isError: true };
  }
  const all = ((det.data ?? []) as FireRow[]).filter((f) => inPlace(f, place) && (!nightOnly || f.daynight === 'N'));
  const counted = all.filter((f) => f.confidence !== 'low');
  const note: SourceNote = {
    tool: 'fires_from_space',
    source: 'NASA FIRMS fire detections (VIIRS)',
    params,
    read_at: new Date(now).toISOString(),
    freshness,
    rows: all.length,
  };
  return {
    isError: false,
    note,
    result: {
      source: 'NASA FIRMS, VIIRS active fires (public data). Most dry-season fires are farm burning.',
      read_at: watTime(now),
      freshness: `${freshness}. FIRMS publishes about 3 hours after a satellite pass, so the last hours are not in yet.`,
      window: { since: watTime(since), until: watTime(until) },
      place: place.ward ? `${place.ward}, ${place.lga}` : place.lga ?? 'all of Plateau State',
      ...((det.data ?? []).length >= FIRE_READ_CAP ? { incomplete: `Only the newest ${FIRE_READ_CAP} detections were read. Say so.` } : {}),
      detections: counted.length,
      low_confidence_not_counted: all.length - counted.length,
      night: counted.filter((f) => f.daynight === 'N').length,
      day: counted.filter((f) => f.daynight === 'D').length,
      by_ward: Object.fromEntries(
        Object.entries(tally(counted.map((f) => [f.geo_ward, f.geo_lga].filter(Boolean).join(', ') || 'ward not recorded'))).slice(0, 10),
      ),
      listed: counted.slice(0, LISTED).map((f) => ({
        at: watTime(Date.parse(f.observed_at)),
        night: f.daynight === 'N',
        confidence: f.confidence,
        lga: f.geo_lga,
        ward: f.geo_ward,
        lat: Math.round(f.latitude * 1000) / 1000,
        lng: Math.round(f.longitude * 1000) / 1000,
      })),
      not_listed: Math.max(0, counted.length - LISTED),
    },
  };
}

interface AdvisoryRow {
  kind: string;
  rule: string;
  geo_lga: string;
  geo_ward: string;
  headline: string;
  status: string;
  created_at: string;
  reviewed_at: string | null;
}

async function advisories(db: SupabaseClient, input: Record<string, unknown>, now: number): Promise<ToolOutcome> {
  const place = placeOf(input);
  const { since, until } = windowOf(input, now);
  const kind = str(input, 'kind');
  if (kind && !['UNUSUAL_NIGHT_FIRE', 'WARD_SILENCE'].includes(kind)) throw new BadInput(`unknown kind ${kind}`);
  const params = { ...place, since: new Date(since).toISOString(), until: new Date(until).toISOString(), kind };

  let q = db
    .from('intel_advisories')
    .select('kind, rule, geo_lga, geo_ward, headline, status, created_at, reviewed_at')
    .gte('created_at', new Date(since).toISOString())
    .lte('created_at', new Date(until).toISOString())
    .order('created_at', { ascending: false })
    .limit(500);
  if (kind) q = q.eq('kind', kind);
  const [rows, fireRuns, silenceRuns] = await Promise.all([
    q,
    feedFreshness(db, 'FIRE_ADVISORIES', 'Night-fire check', now),
    feedFreshness(db, 'WARD_CHECK_INS', 'Ward-quiet check', now),
  ]);
  const freshness = `${fireRuns}; ${silenceRuns}`;
  if (rows.error) {
    const note: SourceNote = {
      tool: 'advisories',
      source: 'HQ intelligence advisories',
      params,
      read_at: new Date(now).toISOString(),
      freshness,
      rows: 0,
      error: rows.error.message,
    };
    return { result: { error: `Advisories could not be read: ${rows.error.message}. Say so; do not estimate.`, freshness }, note, isError: true };
  }
  const list = ((rows.data ?? []) as AdvisoryRow[]).filter((r) => inPlace(r, place));
  const note: SourceNote = {
    tool: 'advisories',
    source: 'HQ intelligence advisories',
    params,
    read_at: new Date(now).toISOString(),
    freshness,
    rows: list.length,
  };
  return {
    isError: false,
    note,
    result: {
      source: "HQ's intelligence advisories: warnings for HQ to review, never confirmed events",
      read_at: watTime(now),
      freshness,
      window: { since: watTime(since), until: watTime(until) },
      place: place.ward ? `${place.ward}, ${place.lga}` : place.lga ?? 'all of Plateau State',
      advisories: list.length,
      by_kind: tally(list.map((r) => r.kind)),
      by_review: tally(list.map((r) => r.status)),
      listed: list.slice(0, LISTED).map((r) => ({
        kind: r.kind,
        rule: r.rule,
        lga: r.geo_lga,
        ward: r.geo_ward,
        headline: r.headline,
        review: r.status,
        raised: watTime(Date.parse(r.created_at)),
      })),
      not_listed: Math.max(0, list.length - LISTED),
    },
  };
}

function findPlace(input: Record<string, unknown>): ToolOutcome {
  const name = str(input, 'name');
  if (!name) throw new BadInput('name is required');
  const lga = str(input, 'lga');
  const found = lookupPlace(name, lga);
  if (found.matches.length > 0) {
    return { isError: false, note: null, result: { matches: found.matches.map((m) => (m.ward ? { lga: m.lga, ward: m.ward } : { lga: m.lga })) } };
  }
  return {
    isError: false,
    note: null,
    result: {
      matches: [],
      suggestions: found.suggestions,
      note: found.suggestions.length
        ? 'No exact match. Use a suggestion only if it is clearly the place meant; otherwise ask the commander.'
        : 'This is not a ward or LGA of Plateau State that Plateau Eye knows. Say so; do not substitute another place.',
    },
  };
}

/**
 * Runs one tool. Never throws: a bad input or a failed read comes back as an
 * error result the model must report, not paper over.
 */
export async function runAskMapTool(
  db: SupabaseClient,
  name: string,
  input: unknown,
  now: number = Date.now(),
): Promise<ToolOutcome> {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  try {
    switch (name) {
      case 'find_place':
        return findPlace(args);
      case 'count_incidents':
        return await countIncidents(db, args, now);
      case 'fires_from_space':
        return await firesFromSpace(db, args, now);
      case 'advisories':
        return await advisories(db, args, now);
      default:
        return { isError: true, note: null, result: { error: `No tool called ${name}.` } };
    }
  } catch (e) {
    if (e instanceof BadInput) return { isError: true, note: null, result: { error: e.message } };
    return { isError: true, note: null, result: { error: `The read failed: ${(e as Error).message}. Say so; do not estimate.` } };
  }
}
