/**
 * Outbound webhook: tell SHIFTUP when a contest event happens on The XI.
 *
 * - Signed JSON: header `X-XI-Signature: sha256=<hex HMAC-SHA256(body, XI_WEBHOOK_SECRET)>`
 * - Target: SHIFTUP_WEBHOOK_URL (default https://www.shiftup.club/api/xi/webhook)
 * - Never throws: network/HTTP/config failures are logged and swallowed so
 *   contest flows can't break. Call sites also run it inside `after()`.
 * - event_id is deterministic (type + contest + user), so SHIFTUP can dedupe
 *   replays and our own re-sends.
 *
 * Events: contest_entered, contest_top_25, contest_top_3, contest_winner.
 * At results time each user gets the single most specific event: rank 1 →
 * contest_winner, ranks 2–3 → contest_top_3, otherwise top 25% of the field →
 * contest_top_25.  percentile = share of the field at or below the player's
 * rank, i.e. (n - rank + 1) / n * 100 (100 = best); top 25% ⇔ percentile ≥ 75.
 */

import { createHash, createHmac } from 'node:crypto'
import type { createAdminClient } from '@/lib/supabase/admin'

type Admin = ReturnType<typeof createAdminClient>

export const DEFAULT_SHIFTUP_WEBHOOK_URL = 'https://www.shiftup.club/api/xi/webhook'
export const WEBHOOK_TIMEOUT_MS = 5000

export type ContestEventType =
  | 'contest_entered' | 'contest_top_25' | 'contest_top_3' | 'contest_winner'

export interface ContestEvent {
  event_id: string
  event_type: ContestEventType
  xi_user_id: string
  contest_id: string
  match_id: string | null
  rank?: number
  percentile?: number
  is_prize_contest: boolean
}

export function signWebhookBody(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

export function eventIdFor(type: ContestEventType, contestId: string, xiUserId: string): string {
  return 'evt_' + createHash('sha256').update(`${type}:${contestId}:${xiUserId}`).digest('hex').slice(0, 32)
}

export function classifyRank(rank: number, total: number): ContestEventType | null {
  if (!Number.isFinite(rank) || rank < 1 || total < 1 || rank > total) return null
  if (rank === 1) return 'contest_winner'
  if (rank <= 3) return 'contest_top_3'
  if (rank <= Math.ceil(total * 0.25)) return 'contest_top_25'
  return null
}

export const percentileFor = (rank: number, total: number) =>
  Math.round(((total - rank + 1) / total) * 1000) / 10

/** POST one signed event. Resolves true on 2xx, false otherwise. Never rejects. */
export async function sendShiftupWebhook(event: ContestEvent): Promise<boolean> {
  try {
    const secret = process.env.XI_WEBHOOK_SECRET
    if (!secret) {
      console.error('[shiftup/webhook] XI_WEBHOOK_SECRET not set — event not sent:', event.event_type)
      return false
    }
    const url  = process.env.SHIFTUP_WEBHOOK_URL || DEFAULT_SHIFTUP_WEBHOOK_URL
    const body = JSON.stringify(event)
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'X-XI-Signature': signWebhookBody(body, secret),
        'X-XI-Event-Id':  event.event_id,
      },
      body,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    if (!res.ok) {
      console.error(`[shiftup/webhook] ${event.event_type} → HTTP ${res.status}`)
      return false
    }
    return true
  } catch (err) {
    console.error('[shiftup/webhook] send failed:', (err as Error)?.message ?? err)
    return false
  }
}

// ── Helpers that find the XI user + contest context ─────────────────────────

async function contestContext(admin: Admin, contestId: string) {
  const { data: c } = await admin.from('contests').select('*').eq('id', contestId).maybeSingle()
  if (!c) return null
  let matchId: string | null = c.match_id ?? null
  if (!matchId && c.gameweek_id) {
    const { data: gw } = await admin.from('gameweeks').select('match_id').eq('id', c.gameweek_id).maybeSingle()
    matchId = gw?.match_id ?? null
  }
  const pool = Number(c.final_prize_pool ?? c.prize_pool ?? 0)
  return { matchId, isPrize: pool > 0 }
}

/** Map an XI login (auth) user to their SHIFTUP-linked xi_users row, if any. */
async function xiUserIdFor(admin: Admin, authUserId: string): Promise<string | null> {
  const { data: byAuth } = await admin.from('xi_users').select('id').eq('auth_user_id', authUserId).maybeSingle()
  if (byAuth) return byAuth.id as string
  const { data: au } = await admin.auth.admin.getUserById(authUserId)
  const email = au?.user?.email?.toLowerCase()
  if (!email) return null
  const { data: byEmail } = await admin.from('xi_users').select('id').eq('email', email).maybeSingle()
  return (byEmail?.id as string | undefined) ?? null
}

/** Fire contest_entered for one player. Never throws. */
export async function emitContestEntered(admin: Admin, authUserId: string, contestId: string): Promise<void> {
  try {
    const [xiUserId, ctx] = await Promise.all([xiUserIdFor(admin, authUserId), contestContext(admin, contestId)])
    if (!xiUserId || !ctx) return   // not a SHIFTUP-linked player
    await sendShiftupWebhook({
      event_id: eventIdFor('contest_entered', contestId, xiUserId),
      event_type: 'contest_entered', xi_user_id: xiUserId, contest_id: contestId,
      match_id: ctx.matchId, is_prize_contest: ctx.isPrize,
    })
  } catch (err) {
    console.error('[shiftup/webhook] emitContestEntered failed:', (err as Error)?.message ?? err)
  }
}

/** After final ranks exist: fire winner / top_3 / top_25 for linked players. Never throws. */
export async function emitContestResults(admin: Admin, contestId: string): Promise<void> {
  try {
    const ctx = await contestContext(admin, contestId)
    if (!ctx) return
    const { data: teams } = await admin
      .from('contest_teams').select('user_id, rank').eq('contest_id', contestId).not('rank', 'is', null)
    const total = teams?.length ?? 0
    if (!teams || !total) return

    for (const t of teams) {
      const type = classifyRank(Number(t.rank), total)
      if (!type) continue
      const xiUserId = await xiUserIdFor(admin, t.user_id as string)
      if (!xiUserId) continue
      await sendShiftupWebhook({
        event_id: eventIdFor(type, contestId, xiUserId),
        event_type: type, xi_user_id: xiUserId, contest_id: contestId, match_id: ctx.matchId,
        rank: Number(t.rank), percentile: percentileFor(Number(t.rank), total),
        is_prize_contest: ctx.isPrize,
      })
    }
  } catch (err) {
    console.error('[shiftup/webhook] emitContestResults failed:', (err as Error)?.message ?? err)
  }
}
