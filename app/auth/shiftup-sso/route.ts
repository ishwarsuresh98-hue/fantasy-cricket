/**
 * GET /auth/shiftup-sso?token=…
 *
 * Browser landing for a SHIFTUP launch URL. Verifies the signed token,
 * consumes it exactly once, then signs the player in via a server-generated
 * Supabase magic-link token (no password, no email sent) and redirects to the
 * requested same-site path. Any failure → /login?error=sso_failed.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { verifySsoToken, safeRedirectPath } from '@/lib/xi/sso'

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url)
  const fail = (why: string) => {
    console.warn('[auth/shiftup-sso] rejected:', why)
    return NextResponse.redirect(new URL('/login?error=sso_failed', origin), { headers: HEADERS })
  }

  const token = searchParams.get('token') ?? ''
  let verdict
  try { verdict = verifySsoToken(token) } catch (e) {
    console.error('[auth/shiftup-sso] misconfigured:', (e as Error).message)
    return fail('misconfigured')
  }
  if (!verdict.ok) return fail(verdict.reason)
  const { jti, xid, em, rp } = verdict.payload

  const admin = createAdminClient()

  // Single use: only one request can flip used_at from NULL.
  const { data: used, error: useErr } = await admin
    .from('xi_sso_tokens')
    .update({ used_at: new Date().toISOString() })
    .eq('jti', jti).eq('xi_user_id', xid)
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('jti')
  if (useErr || !used?.length) return fail('already_used_or_unknown')

  const { data: xiUser } = await admin
    .from('xi_users').select('id, email, display_name, auth_user_id').eq('id', xid).maybeSingle()
  if (!xiUser || String(xiUser.email).toLowerCase() !== em) return fail('user_mismatch')

  // Magic-link token for the XI login account (created on first launch).
  let link = await admin.auth.admin.generateLink({ type: 'magiclink', email: em })
  if (link.error || !link.data?.properties?.hashed_token) {
    const made = await admin.auth.admin.createUser({
      email: em, email_confirm: true, user_metadata: { display_name: xiUser.display_name },
    })
    if (made.error && !/already|registered|exists/i.test(made.error.message)) return fail('create_user')
    link = await admin.auth.admin.generateLink({ type: 'magiclink', email: em })
  }
  const hashed = link.data?.properties?.hashed_token
  if (link.error || !hashed) return fail('generate_link')

  const supabase = await createClient()
  const { error: otpErr } = await supabase.auth.verifyOtp({ type: 'magiclink', token_hash: hashed })
  if (otpErr) return fail('verify_otp')

  if (!xiUser.auth_user_id && link.data?.user?.id) {
    await admin.from('xi_users').update({ auth_user_id: link.data.user.id }).eq('id', xid)
  }

  return NextResponse.redirect(new URL(safeRedirectPath(rp), origin), { headers: HEADERS })
}
