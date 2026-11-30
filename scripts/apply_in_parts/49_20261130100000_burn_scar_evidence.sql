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
-- 20261130100000_burn_scar_evidence.sql
-- ----------------------------------------------------------------------------
DO $apply$ BEGIN RAISE NOTICE 'applying 20261130100000_burn_scar_evidence.sql'; END $apply$;

-- Burn-scar evidence from Sentinel-2, attached to an incident.
--
-- Phase 2C of the intelligence layer. When HQ asks for it on an incident, the
-- console's server finds the clearest Sentinel-2 images of a 3 km square
-- around the incident before and after it, compares them with the burn index
-- (dNBR), and records here what it found: the two scenes and their dates, the
-- burned area by severity, how much of the square was clear, one sentence
-- saying so, and the three pictures (before, after, the burn map), kept in
-- the private storage bucket `intel-evidence`.
--
-- It is evidence that ground changed the way burned ground changes, between
-- two dates. It says nothing about who burned it or why, and an image is days
-- old, not live. Every row says its dates; a missing clear image is a row
-- that says so, never a row that says "no burn".
--
-- ## Who writes, who reads
--
--   * The server writes rows and pictures (service role), on HQ's request
--     through POST /api/intel/burn-scar, which checks the caller is HQ.
--   * HQ reads them (is_hq_desk(), from 20261130000000), as it reads the
--     advisories. The pictures are fetched through the server, which hands
--     out short-lived signed links after the same check; the bucket has no
--     policy for any signed-in account at all.
--   * Nobody edits or deletes evidence from the console. It is a record of
--     what the satellite showed when it was asked.

CREATE TABLE IF NOT EXISTS public.burn_scar_evidence (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id      UUID NOT NULL REFERENCES public.alerts(id) ON DELETE CASCADE,
  requested_by  UUID REFERENCES public.profiles(id) ON DELETE SET NULL,

  -- DONE: an area was measured. NO_CLEAR_IMAGE: no clear scene on one side
  -- yet. TOO_CLOUDY: scenes found, but too little of the square clear in both.
  -- FAILED: the request itself failed (`error` says why).
  status        TEXT NOT NULL CHECK (status IN ('DONE', 'NO_CLEAR_IMAGE', 'TOO_CLOUDY', 'FAILED')),
  summary       TEXT NOT NULL,
  error         TEXT,

  -- The square looked at: west, south, east, north (WGS84).
  bbox          DOUBLE PRECISION[] CHECK (bbox IS NULL OR array_length(bbox, 1) = 4),

  before_scene  TEXT,
  before_at     TIMESTAMPTZ,
  before_cloud  REAL,
  after_scene   TEXT,
  after_at      TIMESTAMPTZ,
  after_cloud   REAL,

  -- Hectares burned at any severity, and per class (Key & Benson dNBR).
  burned_ha     NUMERIC(10, 2),
  by_class      JSONB,
  -- Share of the square clear in both images, 0..1.
  clear_share   REAL CHECK (clear_share IS NULL OR clear_share BETWEEN 0 AND 1),

  -- Paths in the private bucket `intel-evidence`.
  before_image  TEXT,
  after_image   TEXT,
  dnbr_image    TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- The dates go with any comparison: evidence without them is not evidence.
  CONSTRAINT burn_scar_evidence_dated CHECK (
    status NOT IN ('DONE', 'TOO_CLOUDY') OR (before_at IS NOT NULL AND after_at IS NOT NULL AND before_at < after_at)
  )
);

CREATE INDEX IF NOT EXISTS burn_scar_evidence_alert_idx
  ON public.burn_scar_evidence (alert_id, created_at DESC);

COMMENT ON TABLE public.burn_scar_evidence IS
  'Sentinel-2 before/after burn evidence (dNBR) for an incident, on HQ''s '
  'request. Written by the server; read by HQ only.';

ALTER TABLE public.burn_scar_evidence ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "burn_scar_evidence_select_hq" ON public.burn_scar_evidence;
CREATE POLICY "burn_scar_evidence_select_hq" ON public.burn_scar_evidence
  FOR SELECT TO authenticated
  USING (public.is_hq_desk());

-- No INSERT, UPDATE or DELETE policy: only the service role writes.
REVOKE ALL ON public.burn_scar_evidence FROM PUBLIC, anon;
REVOKE ALL ON public.burn_scar_evidence FROM authenticated;
GRANT SELECT ON public.burn_scar_evidence TO authenticated;
GRANT ALL ON public.burn_scar_evidence TO service_role;

-- ── The pictures ────────────────────────────────────────────────────────────
--
-- A PRIVATE bucket, and no storage policy for it at all: only the service
-- role reads or writes, and the console's server hands HQ short-lived signed
-- links after checking who is asking. Small PNGs only.
DO $storage$
BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'no storage schema in this database; skipping intel-evidence bucket';
    RETURN;
  END IF;
  INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  VALUES ('intel-evidence', 'intel-evidence', false, 5242880, ARRAY['image/png'])
  ON CONFLICT (id) DO UPDATE
    SET public             = false,
        file_size_limit    = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;
END $storage$;



