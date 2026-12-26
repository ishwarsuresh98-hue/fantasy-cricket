/**
 * Signed, short-lived (60 s), single-use SSO launch tokens.
 *
 * Token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).
 * Signature and expiry are checked here; single use is enforced by the
 * xi_sso_tokens table (see /auth/shiftup-sso).
 */

import { createHmac } from 'node:crypto'
import { safeEqual } from '@/lib/xi/auth'

export const SSO_TTL_SECONDS = 60
export const DEFAULT_LANDING = '/dashboard'

export interface SsoPayload {
  jti: string   // token id (uuid), the single-use key
  xid: string   // xi_user_id
  em:  string   // lower-cased email
  rp:  string   // validated redirect path
  exp: number   // unix seconds
}

function secret(): string {
  const s = process.env.XI_SSO_SECRET
  if (s) return s
  const k = process.env.XI_API_KEY
  if (!k) throw new Error('XI_SSO_SECRET (or XI_API_KEY) is not set')
  // Domain-separated so the SSO signing key is not the bearer key itself
  return createHmac('sha256', k).update('xi-sso-v1').digest('hex')
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')
const mac = (data: string) => createHmac('sha256', secret()).update(data).digest('base64url')

export function signSsoToken(p: SsoPayload): string {
  const body = b64(JSON.stringify(p))
  return `${body}.${mac(body)}`
}

export type SsoVerdict =
  | { ok: true; payload: SsoPayload }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' }

export function verifySsoToken(token: string, nowMs = Date.now()): SsoVerdict {
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' }
  if (!safeEqual(parts[1], mac(parts[0]))) return { ok: false, reason: 'bad_signature' }
  let p: SsoPayload
  try {
    p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (!p?.jti || !p.xid || !p.em || typeof p.exp !== 'number') return { ok: false, reason: 'malformed' }
  if (nowMs / 1000 >= p.exp) return { ok: false, reason: 'expired' }
  return { ok: true, payload: p }
}

/** Same-site relative paths only — blocks open redirects ("//evil.com", "https:", "\\"). */
export function safeRedirectPath(input: unknown): string {
  if (typeof input !== 'string') return DEFAULT_LANDING
  const p = input.trim()
  if (!p.startsWith('/') || p.startsWith('//') || p.includes('\\') || /[\u0000-\u001f]/.test(p)) {
    return DEFAULT_LANDING
  }
  return p
}
