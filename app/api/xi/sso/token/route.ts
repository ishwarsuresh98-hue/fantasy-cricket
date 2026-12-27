/**
 * POST /api/xi/sso/token
 *
 * Server-to-server. SHIFTUP asks for a launch URL that signs the player
 * straight into The XI. Authentication: Bearer XI_API_KEY.
 *
 * Body:     { xi_user_id: uuid, email: string, redirect_path?: "/path" }
 * Response: 200 { launch_url, expires_in: 60 }
 *           400 bad input · 401 · 403 email does not belong to that XI user · 404
 *
 * The URL is `${base}/auth/shiftup-sso?token=…`; the token is HMAC-signed,
 * valid for 60 s and can be exchanged once.
 */

import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyXiApiKey, safeEqual } from '@/lib/xi/auth'
import { signSsoToken, safeRedirectPath, SSO_TTL_SECONDS } from '@/lib/xi/sso'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest) {
  const authError = verifyXiApiKey(req)
  if (authError) return authError

  let body: Record<string, unknown>
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const xiUserId = String(body.xi_user_id ?? '').trim()
  const email    = String(body.email ?? '').trim().toLowerCase()
  if (!UUID_RE.test(xiUserId) || !email) {
    return NextResponse.json({ error: 'xi_user_id (uuid) and email are required' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { data: user, error } = await admin
    .from('xi_users').select('id, email').eq('id', xiUserId).maybeSingle()
  if (error) return NextResponse.json({ error: 'Lookup failed' }, { status: 500 })
  if (!user)  return NextResponse.json({ error: 'XI user not found' }, { status: 404 })
  if (!safeEqual(String(user.email).toLowerCase(), email)) {
    return NextResponse.json({ error: 'Email does not match XI user' }, { status: 403 })
  }

  const jti = randomUUID()
  const exp = Math.floor(Date.now() / 1000) + SSO_TTL_SECONDS
  const { error: insErr } = await admin.from('xi_sso_tokens').insert({
    jti, xi_user_id: xiUserId, expires_at: new Date(exp * 1000).toISOString(),
  })
  if (insErr) {
    console.error('[xi/sso/token] insert error:', insErr.message)
    return NextResponse.json({ error: 'Failed to issue token' }, { status: 500 })
  }

  const token = signSsoToken({ jti, xid: xiUserId, em: email, rp: safeRedirectPath(body.redirect_path), exp })
  const base  = (process.env.XI_PUBLIC_URL ?? 'https://www.the-xi.app').replace(/\/+$/, '')

  return NextResponse.json(
    { launch_url: `${base}/auth/shiftup-sso?token=${encodeURIComponent(token)}&embed=shiftup`, expires_in: SSO_TTL_SECONDS },
    { headers: NO_STORE },
  )
}
