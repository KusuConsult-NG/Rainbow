/**
 * The partner-agency API, server side: keys, the log, and the two queries.
 *
 * Phase 3 of the intelligence layer. Every partner agency may query the
 * picture, read-only, within its tier (the owner's decision). An agency's
 * system calls with an API key that HQ issued; the same two queries are
 * offered as REST (`/api/partner/v1/picture`, `/api/partner/v1/incidents`)
 * and as MCP tools (`/api/partner/mcp`), so an agency's own assistant can ask
 * them too, the way God's Eye View exposes its picture.
 *
 * What an agency sees is decided in SQL, once (migration 20261201100000):
 * the incidents handed to it, without who reported them; counts per ward for
 * the rest; never a complaint against security personnel. Plus fires seen
 * from space, which are public. This file adds who is asking, how often, and
 * the record: every call, accepted or refused, is a row HQ reads.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AGENCY_CODES, type AgencyCode } from './agencies';

/** Calls per key per minute before the key is refused for the rest of the minute. */
export const RATE_PER_MINUTE = 60;
/** How far back the ward counts look. */
export const PICTURE_DAYS = 7;
/** How far back an incident list may reach. */
export const MAX_INCIDENT_DAYS = 30;
const DAY = 86_400_000;

export type Outcome = 'OK' | 'BAD_KEY' | 'REVOKED' | 'RATE_LIMITED' | 'BAD_REQUEST';
export type PartnerQuery = 'picture' | 'incidents';

export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** A new key for an agency: shown once, stored only as its hash. */
export function newKey(agency: AgencyCode): { key: string; hash: string; prefix: string } {
  const key = `rbw_${agency.toLowerCase()}_${randomBytes(24).toString('base64url')}`;
  return { key, hash: hashKey(key), prefix: key.slice(0, 12) };
}

export function isAgency(v: unknown): v is AgencyCode {
  return typeof v === 'string' && (AGENCY_CODES as readonly string[]).includes(v);
}

export interface Caller {
  keyId: string;
  agency: AgencyCode;
}

/** The key from `Authorization: Bearer …`, or null. */
export function bearerKey(request: Request): string | null {
  const h = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

async function log(
  admin: SupabaseClient,
  entry: { keyId: string | null; agency: string | null; query: string; params: Record<string, unknown>; outcome: Outcome; rows: number },
) {
  await admin.from('partner_api_queries').insert({
    key_id: entry.keyId,
    agency: entry.agency,
    query: entry.query,
    params: entry.params,
    outcome: entry.outcome,
    rows_out: entry.rows,
  });
}

/** Who is calling, or why not. Every refusal is logged. */
export async function authenticate(
  admin: SupabaseClient,
  key: string | null,
  query: string,
  now: number = Date.now(),
): Promise<{ caller: Caller } | { outcome: Outcome; status: 401 | 429 }> {
  if (!key) {
    await log(admin, { keyId: null, agency: null, query, params: {}, outcome: 'BAD_KEY', rows: 0 });
    return { outcome: 'BAD_KEY', status: 401 };
  }
  const { data: row } = await admin
    .from('partner_api_keys')
    .select('id, agency, revoked_at')
    .eq('key_hash', hashKey(key))
    .maybeSingle();
  if (!row || !isAgency(row.agency)) {
    await log(admin, { keyId: null, agency: null, query, params: {}, outcome: 'BAD_KEY', rows: 0 });
    return { outcome: 'BAD_KEY', status: 401 };
  }
  if (row.revoked_at) {
    await log(admin, { keyId: row.id, agency: row.agency, query, params: {}, outcome: 'REVOKED', rows: 0 });
    return { outcome: 'REVOKED', status: 401 };
  }
  const { count } = await admin
    .from('partner_api_queries')
    .select('id', { count: 'exact', head: true })
    .eq('key_id', row.id)
    .gte('at', new Date(now - 60_000).toISOString());
  if ((count ?? 0) >= RATE_PER_MINUTE) {
    await log(admin, { keyId: row.id, agency: row.agency, query, params: {}, outcome: 'RATE_LIMITED', rows: 0 });
    return { outcome: 'RATE_LIMITED', status: 429 };
  }
  await admin.from('partner_api_keys').update({ last_used_at: new Date(now).toISOString() }).eq('id', row.id);
  return { caller: { keyId: row.id, agency: row.agency } };
}

export interface QueryResult {
  status: number;
  body: Record<string, unknown>;
}

/** Run one query for an authenticated caller, and log it. */
export async function runQuery(
  admin: SupabaseClient,
  caller: Caller,
  query: PartnerQuery,
  params: Record<string, unknown>,
  now: number = Date.now(),
): Promise<QueryResult> {
  const record = (outcome: Outcome, rows: number) =>
    log(admin, { keyId: caller.keyId, agency: caller.agency, query, params, outcome, rows });

  if (query === 'incidents') {
    const raw = params.since;
    const since = raw === undefined || raw === null || raw === '' ? now - 7 * DAY : Date.parse(String(raw));
    if (!Number.isFinite(since) || since < now - MAX_INCIDENT_DAYS * DAY || since > now) {
      await record('BAD_REQUEST', 0);
      return { status: 400, body: { error: `since must be an ISO time within the last ${MAX_INCIDENT_DAYS} days` } };
    }
    const { data, error } = await admin.rpc('partner_incidents', {
      p_agency: caller.agency,
      p_since: new Date(since).toISOString(),
    });
    if (error) return { status: 500, body: { error: error.message } };
    const incidents = (data ?? []) as unknown[];
    await record('OK', incidents.length);
    return {
      status: 200,
      body: {
        agency: caller.agency,
        generated_at: new Date(now).toISOString(),
        since: new Date(since).toISOString(),
        note: 'Incidents handed to your agency. Nothing about who reported them is included; read those on the liaison desk.',
        incidents,
      },
    };
  }

  const since = new Date(now - PICTURE_DAYS * DAY).toISOString();
  const [wards, fires] = await Promise.all([
    admin.rpc('partner_ward_picture', { p_since: since }),
    admin
      .from('fire_detections')
      .select('latitude, longitude, observed_at, daynight, confidence, geo_lga, geo_ward')
      .in('confidence', ['nominal', 'high'])
      .gte('observed_at', new Date(now - 2 * DAY).toISOString())
      .limit(2000),
  ]);
  if (wards.error) return { status: 500, body: { error: wards.error.message } };
  const wardRows = (wards.data ?? []) as unknown[];
  const fireRows = fires.error ? [] : ((fires.data ?? []) as unknown[]);
  await record('OK', wardRows.length + fireRows.length);
  return {
    status: 200,
    body: {
      agency: caller.agency,
      generated_at: new Date(now).toISOString(),
      wards: {
        since,
        note: 'Open incidents per ward and their categories, statewide. Counts only: nothing about any one incident.',
        rows: wardRows,
      },
      fires: {
        since: new Date(now - 2 * DAY).toISOString(),
        note: 'NASA FIRMS VIIRS detections, nominal or high confidence. Most are farm burning.',
        available: !fires.error,
        rows: fireRows,
      },
    },
  };
}
