/**
 * SHIFTUP iframe embed helpers.
 *
 * The XI is framed at https://www.shiftup.club/community/fantasy. Cross-site
 * iframes cannot use SameSite=Lax cookies, so production HTTPS sessions use
 * SameSite=None; Secure. Embed mode is signalled by ?embed=shiftup, the
 * xi_embed cookie, Sec-Fetch-Dest: iframe, or a SHIFTUP Referer.
 */

export const SHIFTUP_EMBED_PARAM = 'embed'
export const SHIFTUP_EMBED_VALUE = 'shiftup'
export const SHIFTUP_EMBED_COOKIE = 'xi_embed'

export const SHIFTUP_FRAME_ANCESTORS =
  "frame-ancestors 'self' https://www.shiftup.club https://shiftup.club"

export const SHIFTUP_ORIGINS = [
  'https://www.shiftup.club',
  'https://shiftup.club',
] as const

export function isShiftupEmbedValue(value: string | null | undefined): boolean {
  return value === SHIFTUP_EMBED_VALUE
}

export function isShiftupOrigin(originOrReferer: string | null | undefined): boolean {
  if (!originOrReferer) return false
  try {
    const url = new URL(originOrReferer)
    return (SHIFTUP_ORIGINS as readonly string[]).includes(url.origin)
  } catch {
    return false
  }
}

export function isHttpsRequest(input: {
  protocol?: string | null
  forwardedProto?: string | null
  nodeEnv?: string | null
}): boolean {
  const forwarded = input.forwardedProto?.split(',')[0]?.trim().toLowerCase()
  if (forwarded) return forwarded === 'https'
  if (input.protocol) return input.protocol.replace(':', '').toLowerCase() === 'https'
  return (input.nodeEnv ?? process.env.NODE_ENV) === 'production'
}

/** Cookie flags for Supabase session cookies. HTTPS → iframe-safe. */
export function sessionCookieOptions(https: boolean): {
  path: string
  sameSite: 'none' | 'lax'
  secure: boolean
  partitioned?: boolean
} {
  if (https) {
    return { path: '/', sameSite: 'none', secure: true, partitioned: true }
  }
  return { path: '/', sameSite: 'lax', secure: false }
}

export function embedCookieOptions(https: boolean): {
  path: string
  sameSite: 'none' | 'lax'
  secure: boolean
  partitioned?: boolean
  maxAge: number
  httpOnly: boolean
} {
  return {
    ...sessionCookieOptions(https),
    maxAge: 60 * 60 * 24 * 30,
    httpOnly: false,
  }
}

export function detectShiftupEmbed(input: {
  embedParam?: string | null
  embedCookie?: string | null
  secFetchDest?: string | null
  referer?: string | null
}): boolean {
  if (isShiftupEmbedValue(input.embedParam)) return true
  if (isShiftupEmbedValue(input.embedCookie)) return true
  if (input.secFetchDest === 'iframe') return true
  if (isShiftupOrigin(input.referer)) return true
  return false
}

/** Keep embed=shiftup on same-site redirects so the framed session stays in embed mode. */
export function withShiftupEmbedParam(path: string, embed: boolean): string {
  if (!embed) return path
  const url = new URL(path, 'https://www.the-xi.app')
  url.searchParams.set(SHIFTUP_EMBED_PARAM, SHIFTUP_EMBED_VALUE)
  return `${url.pathname}${url.search}${url.hash}`
}

export function applyFrameHeaders(headers: Headers): void {
  headers.delete('x-frame-options')
  headers.delete('X-Frame-Options')

  const existing = headers.get('content-security-policy')
  if (!existing) {
    headers.set('Content-Security-Policy', SHIFTUP_FRAME_ANCESTORS)
    return
  }
  if (/frame-ancestors/i.test(existing)) {
    headers.set(
      'Content-Security-Policy',
      existing.replace(/frame-ancestors[^;]*/i, SHIFTUP_FRAME_ANCESTORS),
    )
    return
  }
  headers.set('Content-Security-Policy', `${existing}; ${SHIFTUP_FRAME_ANCESTORS}`)
}
