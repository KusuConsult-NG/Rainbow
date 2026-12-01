import { NextResponse } from 'next/server';
import { HQ_ROLES } from '@/lib/command-roles';
import { isAgency, newKey } from '@/lib/partner-api';
import { getSupabaseAdmin, requireRole } from '@/lib/supabase-server';

/**
 * HQ issues and revokes partner-agency API keys (lib/partner-api.ts).
 *
 *   GET                      the keys, without their hashes
 *   POST { agency, label }   a new key, shown ONCE in the response; only its
 *                            hash is stored
 *   DELETE ?id=…             revoke; the key stops working at once
 *
 * HQ only, the same HQ roles the database uses.
 */
export const dynamic = 'force-dynamic';

const LIST = 'id, agency, label, key_prefix, created_at, revoked_at, last_used_at';

export async function GET() {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const { data, error } = await getSupabaseAdmin()
    .from('partner_api_keys')
    .select(LIST)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ keys: data ?? [] });
}

export async function POST(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  let body: { agency?: unknown; label?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Malformed request body' }, { status: 400 });
  }
  const label = String(body.label ?? '').trim();
  if (!isAgency(body.agency)) return NextResponse.json({ error: 'Choose a partner agency' }, { status: 400 });
  if (!label || label.length > 120) return NextResponse.json({ error: 'Name the system the key is for (up to 120 characters)' }, { status: 400 });

  const k = newKey(body.agency);
  const { data, error } = await getSupabaseAdmin()
    .from('partner_api_keys')
    .insert({ agency: body.agency, label, key_hash: k.hash, key_prefix: k.prefix, created_by: auth.userId })
    .select(LIST)
    .single();
  if (error || !data) return NextResponse.json({ error: error?.message ?? 'not saved' }, { status: 500 });
  return NextResponse.json({ key: k.key, record: data });
}

export async function DELETE(request: Request) {
  const auth = await requireRole(HQ_ROLES);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const id = new URL(request.url).searchParams.get('id') ?? '';
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  const { error } = await getSupabaseAdmin()
    .from('partner_api_keys')
    .update({ revoked_at: new Date().toISOString(), revoked_by: auth.userId })
    .eq('id', id)
    .is('revoked_at', null);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ revoked: id });
}
