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
-- 20261130000000_fire_advisories.sql
-- ----------------------------------------------------------------------------
DO $apply$ BEGIN RAISE NOTICE 'applying 20261130000000_fire_advisories.sql'; END $apply$;

-- Night-fire advisories to HQ.
--
-- Phase 2B of the intelligence layer. Fires seen from space
-- (20261119000000_fires_from_space.sql) are evidence, and most of them are
-- farm burning. An advisory is the rare one that does not fit the ward's own
-- history: a NIGHT fire where, at this time of year, the ward has had none in
-- the seasonal baseline's years (or a surge far beyond its busiest year). The
-- rule is lib/fire-advisory.ts in the console; it runs after each fire fetch
-- and writes here.
--
-- An advisory is not an alarm and not a finding. It says "this ward burned
-- tonight in a way it has not before; someone should look", with its
-- evidence, and HQ reviews every one.
--
-- ## Who writes, who reads
--
--   * The server writes advisories (service role, after the fire fetch). No
--     client can create one, or change what one says.
--   * HQ reads them, and only HQ (is_hq_desk(), below): the decision recorded in the plan is that
--     advisories go to HQ, which reviews everything.
--   * HQ records its review: ACKNOWLEDGED or DISMISSED, by whom, when, and a
--     note. Only those four columns can change from the console (column
--     grants), and the reviewer recorded must be the person signed in.

CREATE TABLE IF NOT EXISTS public.intel_advisories (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  kind          TEXT NOT NULL CHECK (kind IN ('UNUSUAL_NIGHT_FIRE')),
  -- Which rule raised it: RARE (the ward has had no night fires at this time
  -- of year) or SURGE (far beyond its busiest year).
  rule          TEXT NOT NULL CHECK (rule IN ('RARE', 'SURGE')),

  geo_lga       TEXT NOT NULL,
  geo_ward      TEXT NOT NULL,
  -- The evening the night began, Nigerian time.
  night_of      DATE NOT NULL,

  -- Fire cell-days that night: ~440 m cells with a nominal or high night
  -- detection, each counted once however many satellites saw it.
  fire_cells    INTEGER NOT NULL CHECK (fire_cells > 0),
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL,
  -- Where to look: the middle of that night's fires in the ward.
  latitude      DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude     DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),

  headline      TEXT NOT NULL,
  -- The ward's history behind the rule: the baseline years, the night counts
  -- in those weeks per year, and the derived figures.
  evidence      JSONB NOT NULL DEFAULT '{}'::jsonb,

  status        TEXT NOT NULL DEFAULT 'NEW'
                CHECK (status IN ('NEW', 'ACKNOWLEDGED', 'DISMISSED')),
  reviewed_by   UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at   TIMESTAMPTZ,
  review_note   TEXT CHECK (review_note IS NULL OR length(review_note) <= 500),

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- One advisory per ward per night. A later pass the same night updates its
  -- count and evidence; it does not raise a second advisory, and it does not
  -- undo HQ's review.
  CONSTRAINT intel_advisories_once UNIQUE (kind, geo_lga, geo_ward, night_of),
  -- A review names who and when; an unreviewed advisory names neither.
  CONSTRAINT intel_advisories_review_complete CHECK (
    (status = 'NEW' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (status <> 'NEW' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS intel_advisories_open_idx
  ON public.intel_advisories (created_at DESC)
  WHERE status = 'NEW';

CREATE INDEX IF NOT EXISTS intel_advisories_recent_idx
  ON public.intel_advisories (night_of DESC);

COMMENT ON TABLE public.intel_advisories IS
  'Advisories to HQ raised by the intelligence layer (unusual night fires '
  'first). Written by the server; read and reviewed by HQ only.';

-- ── Who is HQ ────────────────────────────────────────────────────────────────
--
-- The HQ desk: every role that holds the HQ rung, in both vocabularies, as
-- roles_for_tier() lists them (the single SQL definition; this asks it rather
-- than spelling names again). Not is_command(), which includes LGA command,
-- and not the legacy is_hq_or_admin(), which knows only one vocabulary and is
-- marked for removal (20261017000000). A deactivated account is not HQ.

CREATE OR REPLACE FUNCTION public.is_hq_desk()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT upper(coalesce(role, '')) = ANY (public.roles_for_tier('HQ'))
            AND is_active IS NOT FALSE
       FROM public.profiles WHERE id = auth.uid()),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.is_hq_desk() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_hq_desk() TO authenticated, service_role;

-- ── Row level security ──────────────────────────────────────────────────────

ALTER TABLE public.intel_advisories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "intel_advisories_select_hq" ON public.intel_advisories;
CREATE POLICY "intel_advisories_select_hq" ON public.intel_advisories
  FOR SELECT TO authenticated
  USING (public.is_hq_desk());

-- The review. The row must stay HQ's to see, and the reviewer recorded must be
-- whoever is signed in: nobody records a review in someone else's name.
DROP POLICY IF EXISTS "intel_advisories_review_hq" ON public.intel_advisories;
CREATE POLICY "intel_advisories_review_hq" ON public.intel_advisories
  FOR UPDATE TO authenticated
  USING (public.is_hq_desk())
  WITH CHECK (public.is_hq_desk() AND reviewed_by = auth.uid());

-- No INSERT or DELETE policy: only the service role, which bypasses RLS,
-- creates advisories, and none is deleted from the console.
REVOKE ALL ON public.intel_advisories FROM PUBLIC, anon;
REVOKE ALL ON public.intel_advisories FROM authenticated;
GRANT SELECT ON public.intel_advisories TO authenticated;
-- Only the review columns. What the advisory SAYS cannot be edited by anyone
-- signed in, HQ included: it is the system's record of what it saw.
GRANT UPDATE (status, reviewed_by, reviewed_at, review_note) ON public.intel_advisories TO authenticated;
GRANT ALL ON public.intel_advisories TO service_role;



