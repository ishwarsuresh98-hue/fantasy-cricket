/**
 * POST /api/xi/matches/performance
 *
 * Called by SHIFTUP at end of match to sync a player's performance and
 * receive calculated fantasy + rewards points back.
 * Authentication: Bearer token (XI_API_KEY) — server-to-server only.
 *
 * Flat JSON body (required: xi_user_id, match_id):
 *   xi_user_id       uuid      XI user (from /api/xi/users/create)
 *   match_id         uuid      SHIFTUP match id
 *   match_date       "YYYY-MM-DD"   optional
 *   opposition       string         optional
 *   runs_scored, balls_faced, fours, sixes          int >= 0  (default 0)
 *   overs_bowled     number >= 0, cricket notation e.g. 3.4 (default 0)
 *   runs_conceded, wickets, catches, run_outs, stumpings   int >= 0 (default 0)
 *   player_of_match  boolean (default false)
 *   Optional, backwards compatible: player_role, is_captain, is_vice_captain,
 *   did_not_bat, maidens, dot_balls
 *
 * Idempotent on (xi_user_id, match_id): resending the same stats changes
 * nothing; resending corrected stats credits only the difference.
 *
 * Response 200: { fantasy_points, rewards_points, new_wallet_balance,
 *   tier_multiplier, breakdown, already_recorded, rewards_delta }
 * Errors: 400 invalid body · 401 · 404 XI user not found · 500
 * Scoring note: overs_bowled, runs_conceded and player_of_match are stored but
 * do not change points (scoring rules are unchanged).
 */

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient }         from '@/lib/supabase/admin'
import { verifyXiApiKey }            from '@/lib/xi/auth'
import { computeBasePoints, applyMultiplier } from '@/lib/scoring'
import type { MatchPerformance }     from '@/types'

// Rewards points = fantasy_points × tier_multiplier × REWARDS_SCALE
// Keeps rewards roughly one-tenth of fantasy points, so wallets don't inflate.
const REWARDS_SCALE = 0.1

/** Map wallet tier → rewards multiplier */
function tierMultiplier(tier: string): number {
  switch (tier) {
    case 'gold':     return 2.0
    case 'silver':   return 1.5
    case 'bronze':
    default:         return 1.0
  }
}

/** Re-derive a simple batting / bowling / fielding breakdown from raw stats. */
function pointsBreakdown(perf: Partial<MatchPerformance>, basePoints: number) {
  // Batting sub-total (re-compute inline — scoring lib exposes one total)
  let batting = 0
  if (!perf.did_not_bat) {
    const runs   = perf.runs_scored  ?? 0
    const balls  = perf.balls_faced  ?? 0
    const fours  = perf.fours        ?? 0
    const sixes  = perf.sixes        ?? 0
    batting += runs + fours + sixes * 2
    if (runs >= 100)       batting += 16
    else if (runs >= 50)   batting += 8
    if (runs === 0 && balls > 0) batting -= 2
    const role = perf.player_role ?? null
    if (role !== 'bowler' && balls >= 10) {
      const sr = (runs / balls) * 100
      if (sr >= 150)       batting += 3
      else if (sr >= 125)  batting += 2
      else if (sr >= 100)  batting += 1
      else if (sr < 75)    batting -= 2
    }
  }

  let bowling = 0
  const wkts    = perf.wickets  ?? 0
  const maidens = perf.maidens  ?? 0
  bowling += wkts * 25
  if (wkts >= 5)       bowling += 16
  else if (wkts >= 4)  bowling += 8
  else if (wkts >= 3)  bowling += 4
  bowling += maidens * 8

  let fielding = 0
  fielding += (perf.catches   ?? 0) * 8
  fielding += (perf.stumpings ?? 0) * 12
  fielding += (perf.run_outs  ?? 0) * 6

  const bonuses = basePoints - batting - bowling - fielding

  return { batting, bowling, fielding, bonuses }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COUNT_FIELDS = [
  'runs_scored', 'balls_faced', 'fours', 'sixes', 'wickets', 'catches',
  'run_outs', 'stumpings', 'runs_conceded', 'maidens', 'dot_balls',
] as const

export async function POST(req: NextRequest) {
  // ── Auth ─────────────────────────────────────────────────────────────────
  const authError = verifyXiApiKey(req)
  if (authError) return authError

  // ── Parse + validate body ────────────────────────────────────────────────
  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const xi_user_id = String(body.xi_user_id ?? '')
  const match_id   = String(body.match_id ?? '')
  if (!UUID_RE.test(xi_user_id) || !UUID_RE.test(match_id)) {
    return NextResponse.json(
      { error: 'xi_user_id and match_id are required and must be UUIDs' },
      { status: 400 },
    )
  }

  const counts: Record<string, number> = {}
  for (const f of COUNT_FIELDS) {
    const v = body[f] === undefined || body[f] === null ? 0 : Number(body[f])
    if (!Number.isInteger(v) || v < 0 || v > 10000) {
      return NextResponse.json({ error: `${f} must be a non-negative integer` }, { status: 400 })
    }
    counts[f] = v
  }

  const overs = body.overs_bowled === undefined || body.overs_bowled === null ? 0 : Number(body.overs_bowled)
  // cricket notation: whole overs + 0-5 balls (3.4 = 3 overs 4 balls)
  if (!Number.isFinite(overs) || overs < 0 || overs > 100 || Math.round((overs % 1) * 10) > 5 ||
      Math.abs(overs * 10 - Math.round(overs * 10)) > 1e-6) {
    return NextResponse.json({ error: 'overs_bowled must be cricket notation, e.g. 3.4' }, { status: 400 })
  }

  const match_date = body.match_date == null || body.match_date === '' ? null : String(body.match_date)
  if (match_date && (!/^\d{4}-\d{2}-\d{2}$/.test(match_date) || Number.isNaN(Date.parse(match_date)))) {
    return NextResponse.json({ error: 'match_date must be YYYY-MM-DD' }, { status: 400 })
  }
  const opposition = body.opposition == null ? null : String(body.opposition).trim().slice(0, 120) || null

  const is_captain      = Boolean(body.is_captain)
  const is_vice_captain = Boolean(body.is_vice_captain)

  const admin = createAdminClient()

  // ── Look up XI user + tier ────────────────────────────────────────────────
  const { data: xiUser, error: userErr } = await admin
    .from('xi_users')
    .select('id, tier')
    .eq('id', xi_user_id)
    .maybeSingle()

  if (userErr) return NextResponse.json({ error: 'Lookup failed' }, { status: 500 })
  if (!xiUser) return NextResponse.json({ error: 'XI user not found' }, { status: 404 })

  // ── Calculate points ──────────────────────────────────────────────────────
  const perf: Partial<MatchPerformance> = {
    player_role: body.player_role as MatchPerformance['player_role'] | undefined,
    runs_scored: counts.runs_scored,
    balls_faced: counts.balls_faced,
    fours:       counts.fours,
    sixes:       counts.sixes,
    did_not_bat: Boolean(body.did_not_bat),
    wickets:     counts.wickets,
    maidens:     counts.maidens,
    dot_balls:   counts.dot_balls,
    catches:     counts.catches,
    stumpings:   counts.stumpings,
    run_outs:    counts.run_outs,
  }

  const basePoints    = computeBasePoints(perf)
  const fantasyPoints = applyMultiplier(basePoints, is_captain, is_vice_captain)
  const multiplier    = tierMultiplier(xiUser.tier ?? 'bronze')
  const rewardsPoints = Math.round(fantasyPoints * multiplier * REWARDS_SCALE)

  // ── Persist atomically: upsert on (xi_user_id, match_id) + credit the delta ─
  const { data: result, error: rpcErr } = await admin.rpc('xi_record_performance', {
    p_xi_user_id: xi_user_id,
    p_match_id:   match_id,
    p_stats: {
      ...perf,
      match_date, opposition,
      overs_bowled:    overs,
      runs_conceded:   counts.runs_conceded,
      player_of_match: Boolean(body.player_of_match),
    },
    p_base:    basePoints,
    p_fantasy: fantasyPoints,
    p_rewards: rewardsPoints,
  })

  if (rpcErr || !result) {
    if (rpcErr?.code === 'P0002') return NextResponse.json({ error: 'XI user not found' }, { status: 404 })
    console.error('[xi/matches/performance] rpc error:', rpcErr)
    return NextResponse.json({ error: 'Failed to record performance' }, { status: 500 })
  }

  const r = result as { new_wallet_balance: number; rewards_delta: number; already_recorded: boolean }
  return NextResponse.json({
    fantasy_points:     fantasyPoints,
    rewards_points:     rewardsPoints,
    new_wallet_balance: r.new_wallet_balance,
    tier_multiplier:    multiplier,
    breakdown:          pointsBreakdown(perf, basePoints),
    already_recorded:   r.already_recorded,
    rewards_delta:      r.rewards_delta,
  })
}
