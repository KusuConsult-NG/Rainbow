--
-- ONE PART OF scripts/apply_all_migrations.sql — generated, do not edit by hand.
--   Regenerate with: python3 scripts/build_apply_in_parts.py
--
-- Run the parts IN NUMBER ORDER, each on its own, letting each finish before the
-- next. The order is not cosmetic: part 02 drops the permissive policy set BY
-- NAME, and several later parts assume columns an earlier part adds.
--
-- Expect `NOTICE: skipping ...` lines — they are the guards that let these files
-- run against a database that does not have a given table yet.
--
-- ONE PART BEHAVES DIFFERENTLY IF YOU RUN IT TWICE. Part 02, the RLS policy
-- migration, is ATOMIC rather than idempotent: it drops the old policy set by
-- name and creates a new one inside its own BEGIN/COMMIT. Run it a second time
-- and it says
--
--     ERROR: policy "profiles_select_self_or_staff" for table "profiles"
--            already exists
--
-- and rolls itself back. That message means THE POLICIES ARE ALREADY IN PLACE.
-- Nothing is half-applied, and part 15 will still report every row PASS.
--
-- Part 15 is the readout: it writes nothing and tells you the truth about the
-- whole set. It needs parts 01-14 applied first, because it checks work they do;
-- run it early and it says so plainly rather than failing on a missing function.
--
-- The LAST part writes nothing. It returns one row per thing that had to be
-- true, and every one of them must read PASS.
--
-- If you can paste the whole of apply_all_migrations.sql in one go, do that
-- instead: one paste cannot be run out of order or stopped halfway by accident.
--

-- ----------------------------------------------------------------------------
-- 20261201100000_partner_api.sql
-- ----------------------------------------------------------------------------
DO $apply$ BEGIN RAISE NOTICE 'applying 20261201100000_partner_api.sql'; END $apply$;

-- The partner-agency API: the same picture, read-only, by tier, every query
-- logged.
--
-- Phase 3 of the intelligence layer. The owner's decision, recorded in the
-- plan: every partner agency (Police, Army, DSS, NSCDC, FRSC, OPSH) may query
-- the picture, read-only, within its tier. An agency's SYSTEM queries it with
-- an API key that HQ issues and can revoke (`/api/partner/v1/...`, and the
-- same tools over MCP at `/api/partner/mcp`). Agency PEOPLE keep using the
-- liaison desk in the console, as before.
--
-- ## What an agency sees ("its tier")
--
-- The liaison rule, applied to a key (20261003000000, 20261015000000):
--
--   * the incidents handed to that agency (`escalated_to_agency`), with
--     their type, status, severity, place and times, and nothing about who
--     reported them: no name, number or description. The liaison desk, where
--     a person signs in, is where an agency reads those;
--   * for the rest of the state, only counts: open incidents per ward, and
--     their categories. Enough to see where things are happening, nothing
--     about any one incident;
--   * fires seen from space, which are public data.
--
-- Never, in any form: a complaint against security personnel
-- (is_oversight_matter()). Those go to HQ and the complainant only, and an
-- agency may be the subject of one. Not even as a count.
--
-- Not in the API: advisories (the plan sends them to HQ), ward check-in
-- counts, burn evidence, anyone's position.
--
-- ## Keys and the log
--
--   * partner_api_keys: one row per key. Only a hash of the key is kept; the
--     key itself is shown once, to the HQ officer who issues it. HQ reads
--     the list and revokes; the server writes.
--   * partner_api_queries: every call, accepted or refused, with the key,
--     the agency, what was asked and how many rows went out. HQ reads it.
--     Kept a year.
--
-- Both written only by the console's server (service role), after it has
-- checked the caller. The two picture functions below are callable by the
-- service role only: the tier rule lives here, once, and the route cannot
-- widen it.

CREATE TABLE IF NOT EXISTS public.partner_api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agency        TEXT NOT NULL CHECK (agency IN ('POLICE', 'ARMY', 'DSS', 'NSCDC', 'FRSC', 'OPSH')),
  label         TEXT NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  -- SHA-256 of the key, hex. The key itself is never stored.
  key_hash      TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  -- The first characters of the key, so HQ can tell keys apart.
  key_prefix    TEXT NOT NULL,
  created_by    UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at    TIMESTAMPTZ,
  revoked_by    UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  last_used_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.partner_api_queries (
  id          BIGSERIAL PRIMARY KEY,
  key_id      UUID REFERENCES public.partner_api_keys(id) ON DELETE SET NULL,
  agency      TEXT,
  -- What was asked: 'picture', 'incidents', or the MCP tool name.
  query       TEXT NOT NULL,
  params      JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- OK, or why it was refused (BAD_KEY, REVOKED, RATE_LIMITED, BAD_REQUEST).
  outcome     TEXT NOT NULL,
  rows_out    INTEGER NOT NULL DEFAULT 0,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS partner_api_queries_key_idx ON public.partner_api_queries (key_id, at DESC);
CREATE INDEX IF NOT EXISTS partner_api_queries_at_idx ON public.partner_api_queries (at DESC);

COMMENT ON TABLE public.partner_api_keys IS
  'API keys HQ issued to partner agencies'' systems. Hash only. HQ reads and '
  'revokes through the console; the server writes.';
COMMENT ON TABLE public.partner_api_queries IS
  'Every partner-API call, accepted or refused, for HQ. Kept a year.';

ALTER TABLE public.partner_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_queries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "partner_api_keys_select_hq" ON public.partner_api_keys;
CREATE POLICY "partner_api_keys_select_hq" ON public.partner_api_keys
  FOR SELECT TO authenticated USING (public.is_hq_desk());

DROP POLICY IF EXISTS "partner_api_queries_select_hq" ON public.partner_api_queries;
CREATE POLICY "partner_api_queries_select_hq" ON public.partner_api_queries
  FOR SELECT TO authenticated USING (public.is_hq_desk());

REVOKE ALL ON public.partner_api_keys FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.partner_api_queries FROM PUBLIC, anon, authenticated;
-- Not the hash: HQ has no use for it, and a column nobody can read cannot leak.
GRANT SELECT (id, agency, label, key_prefix, created_by, created_at, revoked_at, revoked_by, last_used_at)
  ON public.partner_api_keys TO authenticated;
GRANT SELECT ON public.partner_api_queries TO authenticated;
GRANT ALL ON public.partner_api_keys TO service_role;
GRANT ALL ON public.partner_api_queries TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.partner_api_queries_id_seq TO service_role;

-- ── The picture, by tier ────────────────────────────────────────────────────

-- The incidents handed to one agency, without anything about who reported them.
CREATE OR REPLACE FUNCTION public.partner_incidents(p_agency TEXT, p_since TIMESTAMPTZ)
RETURNS TABLE (
  id          UUID,
  type        TEXT,
  status      TEXT,
  severity    TEXT,
  geo_lga     TEXT,
  geo_ward    TEXT,
  latitude    DOUBLE PRECISION,
  longitude   DOUBLE PRECISION,
  created_at  TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.id, a.type, a.status, a.severity, a.geo_lga, a.geo_ward,
         a.latitude, a.longitude, a.created_at, a.updated_at
    FROM public.alerts a
   WHERE coalesce(btrim(p_agency), '') <> ''
     AND upper(coalesce(a.escalated_to_agency, '')) = upper(btrim(p_agency))
     AND NOT public.is_oversight_matter(a.type)
     AND a.created_at >= p_since
   ORDER BY a.created_at DESC
   LIMIT 500;
$$;

-- The rest of the state, as counts: open incidents per ward and their categories.
CREATE OR REPLACE FUNCTION public.partner_ward_picture(p_since TIMESTAMPTZ)
RETURNS TABLE (
  geo_lga        TEXT,
  geo_ward       TEXT,
  open_incidents INTEGER,
  categories     TEXT[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.geo_lga, a.geo_ward, count(*)::int,
         array_agg(DISTINCT upper(btrim(split_part(coalesce(a.type, ''), ' - ', 1))))
    FROM public.alerts a
   WHERE NOT public.is_oversight_matter(a.type)
     AND upper(coalesce(a.status, '')) NOT IN ('RESOLVED', 'CANCELLED')
     AND a.created_at >= p_since
     AND coalesce(btrim(a.geo_ward), '') <> ''
   GROUP BY a.geo_lga, a.geo_ward
   ORDER BY count(*) DESC;
$$;

REVOKE ALL ON FUNCTION public.partner_incidents(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.partner_ward_picture(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_incidents(TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_ward_picture(TIMESTAMPTZ) TO service_role;

-- ── Forgetting ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.purge_partner_api_queries()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.partner_api_queries WHERE at < NOW() - INTERVAL '1 year';
$$;
REVOKE EXECUTE ON FUNCTION public.purge_partner_api_queries() FROM PUBLIC, anon, authenticated;

DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('purge-partner-api-queries')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'purge-partner-api-queries');
    PERFORM cron.schedule('purge-partner-api-queries', '40 3 * * *',
      $job$SELECT public.purge_partner_api_queries();$job$);
  ELSE
    RAISE NOTICE 'pg_cron is not installed; run public.purge_partner_api_queries() daily yourself';
  END IF;
END $cron$;



