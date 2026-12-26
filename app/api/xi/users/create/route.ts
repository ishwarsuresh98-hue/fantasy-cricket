/**
 * POST /api/xi/users/create
 *
 * Called by SHIFTUP when a player signs up (or opens The XI for the first
 * time) to provision / link their XI account. Idempotent: safe to call on
 * every sign-in. Authentication: Bearer XI_API_KEY — server-to-server only.
 *
 * Request body (either ID key is accepted; shiftup_user_id wins if both):
 *   { shiftup_user_id | clubpulse_user_id: uuid, name: string, email: string }
 *
 * Response:
 *   201  { xi_user_id, already_existed: false }   new account created
 *   200  { xi_user_id, already_existed: true }    matched by external ID or
 *                                                 email; SHIFTUP ID linked
 *   400  { error }   401  { error: "Unauthorized" }
 */

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient }         from '@/lib/supabase/admin'
import { verifyXiApiKey }            from '@/lib/xi/auth'

const UUID_RE  = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type Row = { id: string; shiftup_user_id: string | null; clubpulse_user_id: string | null }

export async function POST(req: NextRequest) {
  const authError = verifyXiApiKey(req)
  if (authError) return authError

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const externalId = String(body.shiftup_user_id ?? body.clubpulse_user_id ?? '').trim()
  const name       = String(body.name  ?? '').trim()
  const email      = String(body.email ?? '').trim().toLowerCase()

  if (!externalId || !name || !email) {
    return NextResponse.json(
      { error: 'Missing required fields: shiftup_user_id (or clubpulse_user_id), name, email' },
      { status: 400 },
    )
  }
  if (!UUID_RE.test(externalId)) {
    return NextResponse.json({ error: 'shiftup_user_id must be a UUID' }, { status: 400 })
  }
  if (!EMAIL_RE.test(email)) {
    return NextResponse.json({ error: 'Invalid email' }, { status: 400 })
  }

  const admin = createAdminClient()
  const cols  = 'id, shiftup_user_id, clubpulse_user_id'

  async function find(): Promise<{ row: Row | null; error: boolean }> {
    // 1. Same SHIFTUP / ClubPulse user ID
    for (const col of ['shiftup_user_id', 'clubpulse_user_id'] as const) {
      const { data, error } = await admin.from('xi_users').select(cols).eq(col, externalId).maybeSingle()
      if (error) return { row: null, error: true }
      if (data) return { row: data as Row, error: false }
    }
    // 2. Same email (an existing XI account that is not linked yet)
    const { data, error } = await admin.from('xi_users').select(cols).eq('email', email).maybeSingle()
    if (error) return { row: null, error: true }
    return { row: (data as Row | null) ?? null, error: false }
  }

  async function existing(row: Row) {
    // Link the SHIFTUP ID if the account was matched by email and has none yet.
    // Never overwrite a different, already-linked ID.
    if (!row.shiftup_user_id) {
      const { error } = await admin.from('xi_users').update({ shiftup_user_id: externalId }).eq('id', row.id)
      if (error) console.error('[xi/users/create] link error:', error)
    }
    return NextResponse.json({ xi_user_id: row.id, already_existed: true }, { status: 200 })
  }

  const first = await find()
  if (first.error) return NextResponse.json({ error: 'Failed to look up user' }, { status: 500 })
  if (first.row)   return existing(first.row)

  const { data: created, error } = await admin
    .from('xi_users')
    .insert({
      shiftup_user_id:   externalId,
      clubpulse_user_id: externalId,
      display_name:      name,
      email,
      wallet_balance:    0,
      tier:              'bronze',
      lifetime_earned:   0,
    })
    .select('id')
    .single()

  if (error?.code === '23505') {
    // Lost a race with a concurrent identical request — return that row.
    const again = await find()
    if (again.row) return existing(again.row)
  }
  if (error || !created) {
    console.error('[xi/users/create] insert error:', error)
    return NextResponse.json({ error: 'Failed to create user' }, { status: 500 })
  }

  return NextResponse.json({ xi_user_id: created.id, already_existed: false }, { status: 201 })
}
