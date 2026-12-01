import { NextResponse } from 'next/server';
import { authenticate, bearerKey, runQuery } from '@/lib/partner-api';
import { getSupabaseAdmin } from '@/lib/supabase-server';

/**
 * GET /api/partner/v1/incidents?since=<ISO time>: the incidents handed to the
 * caller's agency, without anything about who reported them. Up to 30 days
 * back; 7 by default. `Authorization: Bearer <key>`. Every call is logged.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const admin = getSupabaseAdmin();
  const auth = await authenticate(admin, bearerKey(request), 'incidents');
  if ('outcome' in auth) return NextResponse.json({ error: auth.outcome }, { status: auth.status });
  const since = new URL(request.url).searchParams.get('since');
  const r = await runQuery(admin, auth.caller, 'incidents', since ? { since } : {});
  return NextResponse.json(r.body, { status: r.status });
}
