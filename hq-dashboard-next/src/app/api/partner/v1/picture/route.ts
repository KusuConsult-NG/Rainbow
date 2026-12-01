import { NextResponse } from 'next/server';
import { authenticate, bearerKey, runQuery } from '@/lib/partner-api';
import { getSupabaseAdmin } from '@/lib/supabase-server';

/**
 * GET /api/partner/v1/picture: the statewide picture for a partner agency's
 * system, read-only. Open incidents per ward and their categories (counts
 * only), and fires seen from space. `Authorization: Bearer <key>`, a key HQ
 * issued. Every call is logged for HQ. lib/partner-api.ts.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const admin = getSupabaseAdmin();
  const auth = await authenticate(admin, bearerKey(request), 'picture');
  if ('outcome' in auth) return NextResponse.json({ error: auth.outcome }, { status: auth.status });
  const r = await runQuery(admin, auth.caller, 'picture', {});
  return NextResponse.json(r.body, { status: r.status });
}
