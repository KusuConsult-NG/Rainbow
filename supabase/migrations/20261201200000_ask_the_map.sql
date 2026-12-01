-- "Ask the map": every question HQ asks, the answer, the reads behind it, and
-- whether HQ marked the answer wrong.
--
-- Phase 3 of the intelligence layer. A commander asks in English, Hausa or
-- Pidgin; the console's server reads the database with the commander's own
-- session and Claude writes the answer from those reads only
-- (hq-dashboard-next/src/lib/ask-map.ts). The plan measures the assistant by
-- "questions answered by Ask the map, and answers marked wrong": this table is
-- that measure, and the record of what was said to whom.
--
--   * Written only by the console's server (service role), after it has
--     checked the asker is HQ.
--   * Read by HQ (is_hq_desk()): any HQ officer can see the desk's questions,
--     as they can see each other's actions on the board.
--   * An answer is marked wrong through the server too, which records who
--     and when; the mark can be cleared, the question and answer cannot be
--     edited.
--   * Kept a year, like the partner-API log.
--
-- What the record holds is what was asked and answered, plus `sources`: one
-- entry per database read (what was read, with which filters, when, and how
-- fresh the feed was). Never the rows themselves.

CREATE TABLE IF NOT EXISTS public.ask_map_questions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asked_by        UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  asked_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  question        TEXT NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 500),
  answer          TEXT NOT NULL DEFAULT '',
  -- One entry per database read behind the answer (lib/ask-map-tools.ts SourceNote).
  sources         JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sources) = 'array'),
  -- end_turn, refusal, max_tokens, rounds (the console's cap), or error.
  stop            TEXT NOT NULL,
  model           TEXT,
  rounds          INTEGER NOT NULL DEFAULT 0,
  answered_ms     INTEGER,
  error           TEXT,
  marked_wrong_at TIMESTAMPTZ,
  marked_wrong_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  wrong_note      TEXT CHECK (wrong_note IS NULL OR length(wrong_note) <= 500),
  CONSTRAINT ask_map_questions_mark_whole CHECK (
    (marked_wrong_at IS NULL AND marked_wrong_by IS NULL AND wrong_note IS NULL)
    OR (marked_wrong_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ask_map_questions_at_idx ON public.ask_map_questions (asked_at DESC);
CREATE INDEX IF NOT EXISTS ask_map_questions_asker_idx ON public.ask_map_questions (asked_by, asked_at DESC);

COMMENT ON TABLE public.ask_map_questions IS
  'Ask the map: each HQ question, the answer, the database reads behind it, '
  'and whether HQ marked it wrong. Server writes; HQ reads. Kept a year.';

ALTER TABLE public.ask_map_questions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ask_map_questions_select_hq" ON public.ask_map_questions;
CREATE POLICY "ask_map_questions_select_hq" ON public.ask_map_questions
  FOR SELECT TO authenticated USING (public.is_hq_desk());

REVOKE ALL ON public.ask_map_questions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ask_map_questions TO authenticated;
GRANT ALL ON public.ask_map_questions TO service_role;

-- ── Forgetting ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.purge_ask_map_questions()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.ask_map_questions WHERE asked_at < NOW() - INTERVAL '1 year';
$$;
REVOKE EXECUTE ON FUNCTION public.purge_ask_map_questions() FROM PUBLIC, anon, authenticated;

DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('purge-ask-map-questions')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'purge-ask-map-questions');
    PERFORM cron.schedule('purge-ask-map-questions', '50 3 * * *',
      $job$SELECT public.purge_ask_map_questions();$job$);
  ELSE
    RAISE NOTICE 'pg_cron is not installed; run public.purge_ask_map_questions() daily yourself';
  END IF;
END $cron$;
