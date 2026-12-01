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
-- 20261201000000_ward_check_ins.sql
-- ----------------------------------------------------------------------------
DO $apply$ BEGIN RAISE NOTICE 'applying 20261201000000_ward_check_ins.sql'; END $apply$;

-- Ward check-ins, and the "ward gone quiet" advisory.
--
-- Phase 3 of the intelligence layer ("Silence as a signal"). Attackers often
-- cut or overwhelm the network, and people flee. If many Rainbow phones in one
-- ward stop checking in within a short time while the wards around it stay
-- normal, HQ gets an advisory. The rule is lib/ward-silence.ts in the console.
--
-- ## What a check-in is, and what it is not
--
-- Every 15 minutes a signed-in phone that has not switched it off in Settings
-- calls public.check_in(). The phone sends NOTHING: no position, no network,
-- no battery. The function reads the ward the account is REGISTERED to (its
-- profile), and adds one to that ward's count for the current 15 minutes.
--
-- What is kept:
--   * ward_check_ins: per ward, per 15 minutes, how many phones checked in.
--     Counts only. Kept 30 days, for "what is normal for this ward".
--   * ward_check_in_once: which account has already been counted in which 15
--     minutes, so a phone that calls twice counts once. Deleted after 2 hours,
--     and readable by nobody, HQ included.
--
-- What is never kept: where a phone was, and, after 2 hours, whether a given
-- person's phone was on at all. That is the difference between this and the
-- standing location feed removed in 20260929000000.
--
-- On by default, with a switch in the app's Settings to stop it (the owner's
-- decision, recorded in the plan). The switch is on the phone: a phone that
-- does not call is simply not counted.

-- ── The counts ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ward_check_ins (
  -- The start of the 15-minute window.
  bucket    TIMESTAMPTZ NOT NULL,
  -- Grouped by geo_key, so "GINDIRI  II" and "Gindiri II" are one ward;
  -- the display names are the first spelling seen.
  lga_key   TEXT NOT NULL,
  ward_key  TEXT NOT NULL,
  geo_lga   TEXT NOT NULL,
  geo_ward  TEXT NOT NULL,
  phones    INTEGER NOT NULL CHECK (phones > 0),
  PRIMARY KEY (bucket, lga_key, ward_key)
);

CREATE INDEX IF NOT EXISTS ward_check_ins_recent_idx
  ON public.ward_check_ins (bucket DESC);

COMMENT ON TABLE public.ward_check_ins IS
  'Phones checked in per registered ward per 15 minutes. Counts only: no '
  'person, no position. Kept 30 days. Read by HQ only.';

CREATE TABLE IF NOT EXISTS public.ward_check_in_once (
  user_id  UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  bucket   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, bucket)
);

COMMENT ON TABLE public.ward_check_in_once IS
  'Which account was already counted in which 15 minutes, so a phone counts '
  'once. Deleted after 2 hours. Readable by nobody.';

ALTER TABLE public.ward_check_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ward_check_in_once ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ward_check_ins_select_hq" ON public.ward_check_ins;
CREATE POLICY "ward_check_ins_select_hq" ON public.ward_check_ins
  FOR SELECT TO authenticated
  USING (public.is_hq_desk());

-- No write policy on either table, and no policy at all on
-- ward_check_in_once: the only way in is check_in() below.
REVOKE ALL ON public.ward_check_ins FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ward_check_in_once FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ward_check_ins TO authenticated;
GRANT ALL ON public.ward_check_ins TO service_role;
GRANT ALL ON public.ward_check_in_once TO service_role;

-- ── The check-in ────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.check_in()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lga    TEXT;
  v_ward   TEXT;
  v_bucket TIMESTAMPTZ;
  v_new    INTEGER;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  -- The REGISTERED ward. Nothing the phone says is used.
  SELECT geo_lga, geo_ward INTO v_lga, v_ward
    FROM public.profiles WHERE id = auth.uid();
  IF coalesce(btrim(v_lga), '') = '' OR coalesce(btrim(v_ward), '') = '' THEN
    RETURN false;
  END IF;

  v_bucket := to_timestamp(floor(extract(epoch FROM now()) / 900) * 900);

  INSERT INTO public.ward_check_in_once (user_id, bucket)
  VALUES (auth.uid(), v_bucket)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;
  IF v_new = 0 THEN
    RETURN false; -- already counted in this window
  END IF;

  INSERT INTO public.ward_check_ins (bucket, lga_key, ward_key, geo_lga, geo_ward, phones)
  VALUES (v_bucket, public.geo_key(v_lga), public.geo_key(v_ward), btrim(v_lga), btrim(v_ward), 1)
  ON CONFLICT (bucket, lga_key, ward_key)
  DO UPDATE SET phones = public.ward_check_ins.phones + 1;
  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.check_in() IS
  'Count the caller''s phone once in its registered ward for the current 15 '
  'minutes. Takes nothing from the phone; returns whether it was counted.';

REVOKE ALL ON FUNCTION public.check_in() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_in() TO authenticated;

-- ── Forgetting ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.purge_ward_check_ins()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.ward_check_in_once WHERE bucket < NOW() - INTERVAL '2 hours';
  DELETE FROM public.ward_check_ins WHERE bucket < NOW() - INTERVAL '30 days';
$$;

REVOKE EXECUTE ON FUNCTION public.purge_ward_check_ins() FROM PUBLIC, anon, authenticated;

DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('purge-ward-check-ins')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'purge-ward-check-ins');
    PERFORM cron.schedule(
      'purge-ward-check-ins',
      '*/15 * * * *',
      $job$SELECT public.purge_ward_check_ins();$job$
    );
  ELSE
    RAISE NOTICE
      'pg_cron is not installed; run public.purge_ward_check_ins() every 15 minutes yourself';
  END IF;
END $cron$;

-- ── The advisory ────────────────────────────────────────────────────────────
--
-- intel_advisories (20261130000000) carried one kind. A quiet ward is the
-- second: rule SILENCE, no fire cells, the ward's centroid as its place, and
-- night_of the Nigerian date it went quiet, so one advisory per ward per day.

ALTER TABLE public.intel_advisories ALTER COLUMN fire_cells DROP NOT NULL;

ALTER TABLE public.intel_advisories DROP CONSTRAINT IF EXISTS intel_advisories_kind_check;
ALTER TABLE public.intel_advisories ADD CONSTRAINT intel_advisories_kind_check
  CHECK (kind IN ('UNUSUAL_NIGHT_FIRE', 'WARD_SILENCE'));

ALTER TABLE public.intel_advisories DROP CONSTRAINT IF EXISTS intel_advisories_rule_check;
ALTER TABLE public.intel_advisories ADD CONSTRAINT intel_advisories_rule_check
  CHECK (
    (kind = 'UNUSUAL_NIGHT_FIRE' AND rule IN ('RARE', 'SURGE') AND fire_cells IS NOT NULL)
    OR (kind = 'WARD_SILENCE' AND rule = 'SILENCE')
  );

COMMENT ON TABLE public.intel_advisories IS
  'Advisories to HQ raised by the intelligence layer: unusual night fires and '
  'wards gone quiet. Written by the server; read and reviewed by HQ only.';



