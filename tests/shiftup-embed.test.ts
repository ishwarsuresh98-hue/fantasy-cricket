import { describe, it, expect } from 'vitest'
import {
  SHIFTUP_FRAME_ANCESTORS,
  applyFrameHeaders,
  detectShiftupEmbed,
  isHttpsRequest,
  isShiftupOrigin,
  sessionCookieOptions,
  withShiftupEmbedParam,
} from '@/lib/embed/shiftup'

describe('SHIFTUP frame ancestors', () => {
  it('allows self and both SHIFTUP hosts', () => {
    expect(SHIFTUP_FRAME_ANCESTORS).toBe(
      "frame-ancestors 'self' https://www.shiftup.club https://shiftup.club",
    )
  })

  it('strips blocking X-Frame-Options and sets frame-ancestors', () => {
    const headers = new Headers({ 'X-Frame-Options': 'DENY' })
    applyFrameHeaders(headers)
    expect(headers.get('x-frame-options')).toBeNull()
    expect(headers.get('content-security-policy')).toBe(SHIFTUP_FRAME_ANCESTORS)
  })

  it('preserves existing CSP directives while replacing frame-ancestors', () => {
    const headers = new Headers({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
    })
    applyFrameHeaders(headers)
    const csp = headers.get('content-security-policy')!
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain(SHIFTUP_FRAME_ANCESTORS)
    expect(csp).not.toContain("frame-ancestors 'none'")
  })
})

describe('session cookies for the SHIFTUP iframe', () => {
  it('uses SameSite=None; Secure on HTTPS', () => {
    expect(sessionCookieOptions(true)).toMatchObject({
      sameSite: 'none',
      secure: true,
      partitioned: true,
    })
  })

  it('keeps SameSite=Lax on local HTTP so the cookie can be stored', () => {
    expect(sessionCookieOptions(false)).toMatchObject({
      sameSite: 'lax',
      secure: false,
    })
  })

  it('treats x-forwarded-proto=https as HTTPS', () => {
    expect(isHttpsRequest({ forwardedProto: 'https' })).toBe(true)
    expect(isHttpsRequest({ forwardedProto: 'http', nodeEnv: 'production' })).toBe(false)
  })
})

describe('embed detection', () => {
  it('recognises ?embed=shiftup, the cookie, iframe dest, and SHIFTUP referer', () => {
    expect(detectShiftupEmbed({ embedParam: 'shiftup' })).toBe(true)
    expect(detectShiftupEmbed({ embedCookie: 'shiftup' })).toBe(true)
    expect(detectShiftupEmbed({ secFetchDest: 'iframe' })).toBe(true)
    expect(detectShiftupEmbed({ referer: 'https://www.shiftup.club/community/fantasy' })).toBe(true)
    expect(detectShiftupEmbed({ referer: 'https://shiftup.club/' })).toBe(true)
    expect(detectShiftupEmbed({})).toBe(false)
    expect(isShiftupOrigin('https://evil.example')).toBe(false)
  })

  it('appends embed=shiftup to same-site paths', () => {
    expect(withShiftupEmbedParam('/dashboard', true)).toBe('/dashboard?embed=shiftup')
    expect(withShiftupEmbedParam('/contests?x=2', true)).toBe('/contests?x=2&embed=shiftup')
    expect(withShiftupEmbedParam('/dashboard', false)).toBe('/dashboard')
  })
})
