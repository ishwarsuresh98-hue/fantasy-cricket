import { describe, it, expect, vi, beforeEach } from 'vitest'
import { KEY, XID, req, fakeAdmin } from './helpers'
import { signSsoToken, verifySsoToken, safeRedirectPath } from '@/lib/xi/sso'

let admin: ReturnType<typeof fakeAdmin>
const verifyOtp = vi.fn()
const cookieSet = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { verifyOtp } }) }))
vi.mock('next/headers', () => ({ cookies: async () => ({ set: cookieSet, getAll: () => [], get: () => undefined }) }))

import { POST as issue } from '@/app/api/xi/sso/token/route'
import { GET as consume } from '@/app/auth/shiftup-sso/route'

const now = () => Math.floor(Date.now() / 1000)
const payload = (over = {}) => ({ jti: 'j-1', xid: XID, em: 'sam@example.com', rp: '/dashboard', exp: now() + 60, ...over })

beforeEach(() => { process.env.XI_API_KEY = KEY; delete process.env.XI_SSO_SECRET; verifyOtp.mockReset(); verifyOtp.mockResolvedValue({ error: null }); cookieSet.mockReset() })

describe('token sign / verify', () => {
  it('round-trips a valid token', () => {
    const v = verifySsoToken(signSsoToken(payload()))
    expect(v.ok && v.payload.xid).toBe(XID)
  })
  it('rejects tampering, wrong secret, expiry and junk', () => {
    const t = signSsoToken(payload())
    const [b, s] = t.split('.')
    const forged = Buffer.from(JSON.stringify({ ...payload(), em: 'evil@x.com' })).toString('base64url')
    expect(verifySsoToken(`${forged}.${s}`)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifySsoToken(`${b}.AAAA`)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifySsoToken(t, Date.now() + 61_000)).toEqual({ ok: false, reason: 'expired' })
    expect(verifySsoToken('garbage')).toEqual({ ok: false, reason: 'malformed' })
    process.env.XI_SSO_SECRET = 'other-secret'
    expect(verifySsoToken(t)).toEqual({ ok: false, reason: 'bad_signature' })
  })
  it('only allows same-site relative redirect paths', () => {
    expect(safeRedirectPath('/contests/1?x=2')).toBe('/contests/1?x=2')
    for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', 'javascript:1', undefined, 5]) {
      expect(safeRedirectPath(bad)).toBe('/dashboard')
    }
  })
})

describe('POST /api/xi/sso/token', () => {
  it('issues a 60 s launch_url for a matching user', async () => {
    const calls: { op: string; args: unknown }[] = []
    admin = fakeAdmin({ 'xi_users.select': [{ data: { id: XID, email: 'Sam@Example.com' } }] }, calls)
    const res = await issue(req('/api/xi/sso/token', { body: { xi_user_id: XID, email: 'sam@example.com', redirect_path: '/contests' } }))
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.expires_in).toBe(60)
    const url = new URL(j.launch_url)
    expect(url.origin + url.pathname).toBe('https://www.the-xi.app/auth/shiftup-sso')
    expect(url.searchParams.get('embed')).toBe('shiftup')
    const v = verifySsoToken(url.searchParams.get('token')!)
    expect(v.ok && v.payload.rp).toBe('/contests')
    expect(v.ok && v.payload.exp - now()).toBeLessThanOrEqual(60)
    expect(calls.some((c) => c.op === 'xi_sso_tokens.insert')).toBe(true)
  })
  it('refuses an email that is not the XI user’s, and unknown users', async () => {
    admin = fakeAdmin({ 'xi_users.select': [{ data: { id: XID, email: 'sam@example.com' } }] })
    expect((await issue(req('/api/xi/sso/token', { body: { xi_user_id: XID, email: 'other@example.com' } }))).status).toBe(403)
    admin = fakeAdmin({ 'xi_users.select': [{ data: null }] })
    expect((await issue(req('/api/xi/sso/token', { body: { xi_user_id: XID, email: 'sam@example.com' } }))).status).toBe(404)
    expect((await issue(req('/api/xi/sso/token', { body: { xi_user_id: 'x', email: 'a' } }))).status).toBe(400)
  })
})

describe('GET /auth/shiftup-sso', () => {
  const hit = (token: string, extra = '') => consume(req(`/auth/shiftup-sso?token=${encodeURIComponent(token)}${extra}`, { method: 'GET', auth: null }) as never)
  const happy = () => {
    admin = fakeAdmin({
      'xi_sso_tokens.update': [{ data: [{ jti: 'j-1' }] }],
      'xi_users.select': [{ data: { id: XID, email: 'sam@example.com', display_name: 'Sam', auth_user_id: null } }],
    })
    admin.auth.admin.generateLink = vi.fn().mockResolvedValue({ data: { properties: { hashed_token: 'h' }, user: { id: 'auth-1' } }, error: null })
  }

  it('signs in and redirects to the requested path', async () => {
    happy()
    const res = await hit(signSsoToken(payload({ rp: '/contests' })))
    expect(res.status).toBe(307)
    expect(new URL(res.headers.get('location')!).pathname).toBe('/contests')
    expect(verifyOtp).toHaveBeenCalledWith({ type: 'magiclink', token_hash: 'h' })
  })
  it('preserves embed=shiftup on the post-login redirect', async () => {
    happy()
    const res = await hit(signSsoToken(payload({ rp: '/contests' })), '&embed=shiftup')
    expect(res.status).toBe(307)
    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname).toBe('/contests')
    expect(loc.searchParams.get('embed')).toBe('shiftup')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self' https://www.shiftup.club https://shiftup.club")
    expect(res.headers.get('x-frame-options')).toBeNull()
    const setCookie = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
    expect(setCookie.join('\n')).toMatch(/xi_embed=shiftup/i)
  })
  it('rejects a token that was already used (single use)', async () => {
    happy()
    admin = fakeAdmin({ 'xi_sso_tokens.update': [{ data: [] }] })
    const res = await hit(signSsoToken(payload()))
    expect(new URL(res.headers.get('location')!).search).toBe('?error=sso_failed')
    expect(verifyOtp).not.toHaveBeenCalled()
  })
  it('rejects forged and expired tokens before touching the database', async () => {
    admin = fakeAdmin({})
    for (const t of ['x.y', signSsoToken(payload({ exp: now() - 1 }))]) {
      expect(new URL((await hit(t)).headers.get('location')!).search).toBe('?error=sso_failed')
    }
    expect(verifyOtp).not.toHaveBeenCalled()
  })
  it('rejects when the stored email no longer matches', async () => {
    happy()
    admin = fakeAdmin({ 'xi_sso_tokens.update': [{ data: [{ jti: 'j-1' }] }], 'xi_users.select': [{ data: { id: XID, email: 'changed@example.com' } }] })
    expect(new URL((await hit(signSsoToken(payload()))).headers.get('location')!).search).toBe('?error=sso_failed')
  })
})
