-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 029: SHIFTUP integration — idempotent users, SSO, performance sync
--
-- Run AFTER 028 on the XI Supabase project. Additive and re-runnable.
--
-- 1. xi_users: shiftup_user_id (+ backfill), clubpulse_user_id nullable,
--    auth_user_id link to the XI login account, case-insensitive email unique.
-- 2. xi_match_performances: match_date, opposition, overs_bowled,
--    runs_conceded, player_of_match; fantasy_points becomes NUMERIC because
--    vice-captain x1.5 produces halves (INTEGER rejected them).
-- 3. xi_sso_tokens: single-use launch tokens (60 s).
-- 4. xi_record_performance(): atomic, replay-safe performance + wallet credit.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. xi_users ─────────────────────────────────────────────────────────────────
ALTER TABLE public.xi_users ADD COLUMN IF NOT EXISTS shiftup_user_id UUID;
ALTER TABLE public.xi_users ADD COLUMN IF NOT EXISTS auth_user_id UUID
  REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.xi_users ALTER COLUMN clubpulse_user_id DROP NOT NULL;

-- ClubPulse and SHIFTUP share one ID space (SHIFTUP is the renamed product).
UPDATE public.xi_users SET shiftup_user_id = clubpulse_user_id
 WHERE shiftup_user_id IS NULL AND clubpulse_user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS xi_users_shiftup_user_id_key
  ON public.xi_users (shiftup_user_id) WHERE shiftup_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS xi_users_auth_user_id_key
  ON public.xi_users (auth_user_id) WHERE auth_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS xi_users_email_lower_key
  ON public.xi_users (lower(email));

-- 2. xi_match_performances ────────────────────────────────────────────────────
ALTER TABLE public.xi_match_performances
  ADD COLUMN IF NOT EXISTS match_date       DATE,
  ADD COLUMN IF NOT EXISTS opposition       TEXT,
  ADD COLUMN IF NOT EXISTS overs_bowled     NUMERIC(4,1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS runs_conceded    INTEGER      NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS player_of_match  BOOLEAN      NOT NULL DEFAULT FALSE;

ALTER TABLE public.xi_match_performances
  ALTER COLUMN fantasy_points TYPE NUMERIC(8,1);

-- 3. xi_sso_tokens ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.xi_sso_tokens (
  jti         UUID        PRIMARY KEY,
  xi_user_id  UUID        NOT NULL REFERENCES public.xi_users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS xi_sso_tokens_expires_idx ON public.xi_sso_tokens (expires_at);
ALTER TABLE public.xi_sso_tokens ENABLE ROW LEVEL SECURITY;  -- service role only

-- 4. xi_record_performance ────────────────────────────────────────────────────
-- Locks the user row, upserts the performance on (xi_user_id, match_id) and
-- credits ONLY the difference to what was already credited for that match, so
-- a replayed request changes nothing and a corrected one adjusts the wallet.
CREATE OR REPLACE FUNCTION public.xi_record_performance(
  p_xi_user_id UUID,
  p_match_id   UUID,
  p_stats      JSONB,
  p_base       INTEGER,
  p_fantasy    NUMERIC,
  p_rewards    INTEGER
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_balance INTEGER;
  v_prev    INTEGER;
  v_delta   INTEGER;
BEGIN
  SELECT wallet_balance INTO v_balance
    FROM public.xi_users WHERE id = p_xi_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'xi_user_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT rewards_earned INTO v_prev
    FROM public.xi_match_performances
   WHERE xi_user_id = p_xi_user_id AND match_id = p_match_id;

  v_delta := p_rewards - COALESCE(v_prev, 0);

  INSERT INTO public.xi_match_performances (
    xi_user_id, match_id, match_date, opposition, player_role,
    runs_scored, balls_faced, fours, sixes, did_not_bat,
    overs_bowled, runs_conceded, wickets, maidens, dot_balls,
    catches, stumpings, run_outs, player_of_match,
    base_points, fantasy_points, rewards_earned, synced_at
  ) VALUES (
    p_xi_user_id, p_match_id,
    NULLIF(p_stats->>'match_date','')::date, NULLIF(p_stats->>'opposition',''),
    NULLIF(p_stats->>'player_role',''),
    COALESCE((p_stats->>'runs_scored')::int,0), COALESCE((p_stats->>'balls_faced')::int,0),
    COALESCE((p_stats->>'fours')::int,0), COALESCE((p_stats->>'sixes')::int,0),
    COALESCE((p_stats->>'did_not_bat')::boolean,false),
    COALESCE((p_stats->>'overs_bowled')::numeric,0), COALESCE((p_stats->>'runs_conceded')::int,0),
    COALESCE((p_stats->>'wickets')::int,0), COALESCE((p_stats->>'maidens')::int,0),
    COALESCE((p_stats->>'dot_balls')::int,0), COALESCE((p_stats->>'catches')::int,0),
    COALESCE((p_stats->>'stumpings')::int,0), COALESCE((p_stats->>'run_outs')::int,0),
    COALESCE((p_stats->>'player_of_match')::boolean,false),
    p_base, p_fantasy, p_rewards, NOW()
  )
  ON CONFLICT (xi_user_id, match_id) DO UPDATE SET
    match_date = EXCLUDED.match_date, opposition = EXCLUDED.opposition,
    player_role = EXCLUDED.player_role, runs_scored = EXCLUDED.runs_scored,
    balls_faced = EXCLUDED.balls_faced, fours = EXCLUDED.fours, sixes = EXCLUDED.sixes,
    did_not_bat = EXCLUDED.did_not_bat, overs_bowled = EXCLUDED.overs_bowled,
    runs_conceded = EXCLUDED.runs_conceded, wickets = EXCLUDED.wickets,
    maidens = EXCLUDED.maidens, dot_balls = EXCLUDED.dot_balls,
    catches = EXCLUDED.catches, stumpings = EXCLUDED.stumpings,
    run_outs = EXCLUDED.run_outs, player_of_match = EXCLUDED.player_of_match,
    base_points = EXCLUDED.base_points, fantasy_points = EXCLUDED.fantasy_points,
    rewards_earned = EXCLUDED.rewards_earned, synced_at = NOW();

  IF v_delta <> 0 THEN
    v_balance := v_balance + v_delta;
    UPDATE public.xi_users SET wallet_balance = v_balance WHERE id = p_xi_user_id;
    INSERT INTO public.xi_wallet_transactions
      (xi_user_id, amount, category, reference, balance_after)
    VALUES (p_xi_user_id, v_delta, 'match_performance', p_match_id::text, v_balance);
  END IF;

  RETURN jsonb_build_object(
    'new_wallet_balance', v_balance,
    'rewards_delta',      v_delta,
    'already_recorded',   v_prev IS NOT NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.xi_record_performance(UUID,UUID,JSONB,INTEGER,NUMERIC,INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.xi_record_performance(UUID,UUID,JSONB,INTEGER,NUMERIC,INTEGER)
  TO service_role;
