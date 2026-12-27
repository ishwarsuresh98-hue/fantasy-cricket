/**
 * GET /auth/shiftup-sso?token=…
 *
 * Browser landing for a SHIFTUP launch URL. Verifies the signed token,
 * consumes it exactly once, then signs the player in via a server-generated
 * Supabase magic-link token (no password, no email sent) and redirects to the
 * requested same-site path. Any failure → /login?error=sso_failed.
 *
 * Session cookies are written by the Supabase SSR client using SameSite=None;
 * Secure on HTTPS so the signed-in user stays authenticated inside the
 * SHIFTUP iframe. Embed mode (?embed=shiftup or iframe) is preserved on the
 * post-login redirect and never navigates the SHIFTUP parent window.
 */

import { cookies } from 'next/headers'
import { NextResponse, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { verifySsoToken, safeRedirectPath } from '@/lib/xi/sso'
import {
  SHIFTUP_EMBED_COOKIE,
  SHIFTUP_EMBED_PARAM,
  SHIFTUP_EMBED_VALUE,
  applyFrameHeaders,
  detectShiftupEmbed,
  embedCookieOptions,
  isHttpsRequest,
  withShiftupEmbedParam,
} from '@/lib/embed/shiftup'

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }

function ssoEmbed(request: NextRequest): boolean {
  return detectShiftupEmbed({
    embedParam: request.nextUrl.searchParams.get(SHIFTUP_EMBED_PARAM),
    embedCookie: request.cookies.get(SHIFTUP_EMBED_COOKIE)?.value,
    secFetchDest: request.headers.get('sec-fetch-dest'),
    referer: request.headers.get('referer'),
  })
}

function ssoHttps(request: NextRequest): boolean {
  return isHttpsRequest({
    forwardedProto: request.headers.get('x-forwarded-proto'),
    protocol: request.nextUrl.protocol,
  })
}

async function markEmbed(request: NextRequest, embed: boolean) {
  if (!embed) return
  const store = await cookies()
  store.set(SHIFTUP_EMBED_COOKIE, SHIFTUP_EMBED_VALUE, embedCookieOptions(ssoHttps(request)))
}

function ssoRedirect(request: NextRequest, url: URL, embed: boolean) {
  const res = NextResponse.redirect(url, { headers: HEADERS })
  applyFrameHeaders(res.headers)
  if (embed) {
    res.cookies.set(SHIFTUP_EMBED_COOKIE, SHIFTUP_EMBED_VALUE, embedCookieOptions(ssoHttps(request)))
  }
  return res
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url)
  const embed = ssoEmbed(request)
  const fail = async (why: string) => {
    console.warn('[auth/shiftup-sso] rejected:', why)
    const login = new URL('/login?error=sso_failed', origin)
    if (embed) login.searchParams.set(SHIFTUP_EMBED_PARAM, SHIFTUP_EMBED_VALUE)
    await markEmbed(request, embed)
    return ssoRedirect(request, login, embed)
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

  await markEmbed(request, embed)
  const landing = withShiftupEmbedParam(safeRedirectPath(rp), embed)
  return ssoRedirect(request, new URL(landing, origin), embed)
}
