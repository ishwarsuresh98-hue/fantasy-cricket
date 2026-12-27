import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import {
  SHIFTUP_EMBED_COOKIE,
  SHIFTUP_EMBED_PARAM,
  SHIFTUP_EMBED_VALUE,
  applyFrameHeaders,
  detectShiftupEmbed,
  embedCookieOptions,
  isHttpsRequest,
  sessionCookieOptions,
} from '@/lib/embed/shiftup'

// ── Domain → club slug mapping ────────────────────────────────────────────────
// Add new club domains here as they go live.
const CLUB_DOMAINS: Record<string, string> = {
  'sloughfantasycricket.co.uk': 'slough-cc',
}

// ── Routes that never require authentication ───────────────────────────────────
const PUBLIC_PREFIXES = [
  '/login',
  '/signup',
  '/auth/callback',
  '/auth/shiftup-sso', // Signed single-use SSO launch from SHIFTUP (token verified in the route)
  '/xi',           // The XI platform hub
  '/club-home',    // Public club landing pages
  '/api/webhook',  // Stripe webhook — must be publicly accessible
  '/api/webhooks', // Additional webhook endpoints
  '/api/wise',     // Wise API routes — handle their own auth internally
]

function requestIsHttps(request: NextRequest): boolean {
  return isHttpsRequest({
    forwardedProto: request.headers.get('x-forwarded-proto'),
    protocol: request.nextUrl.protocol,
  })
}

function requestIsShiftupEmbed(request: NextRequest): boolean {
  return detectShiftupEmbed({
    embedParam: request.nextUrl.searchParams.get(SHIFTUP_EMBED_PARAM),
    embedCookie: request.cookies.get(SHIFTUP_EMBED_COOKIE)?.value,
    secFetchDest: request.headers.get('sec-fetch-dest'),
    referer: request.headers.get('referer'),
  })
}

function finish(request: NextRequest, response: NextResponse): NextResponse {
  applyFrameHeaders(response.headers)
  if (requestIsShiftupEmbed(request)) {
    response.cookies.set(
      SHIFTUP_EMBED_COOKIE,
      SHIFTUP_EMBED_VALUE,
      embedCookieOptions(requestIsHttps(request)),
    )
    // Never let a CDN cache a response that sets the embed cookie.
    response.headers.set('Cache-Control', 'private, no-store')
  }
  return response
}

export async function proxy(request: NextRequest) {
  const rawHost = request.headers.get('host') ?? ''
  // Strip www. prefix and port so "www.sloughfantasycricket.co.uk" and
  // "sloughfantasycricket.co.uk" both match the same key.
  const hostname = rawHost.replace(/^www\./, '').replace(/:\d+$/, '')
  const { pathname } = request.nextUrl

  // ── Server-to-server API — never touch the browser session or redirect ─────
  // /api/xi/* is called by SHIFTUP's servers with `Authorization: Bearer
  // <XI_API_KEY>`. There is no cookie session, so the login redirect below
  // would answer 307 -> /login. Every route under /api/xi/ verifies the
  // bearer key itself (lib/xi/auth.ts), so skipping session handling here
  // does not make anything public.
  if (pathname.startsWith('/api/xi/')) {
    return finish(request, NextResponse.next())
  }

  // ── Domain-based rewrites (root path only) ────────────────────────────────
  // These happen before auth so that public landing pages aren't gated.
  //
  //  the-xi.app/              → /xi         (The XI platform hub)
  //  sloughfantasycricket.co.uk/ → /club-home/slough-cc  (club public landing)
  //
  if (pathname === '/') {
    if (hostname === 'the-xi.app') {
      const url = request.nextUrl.clone()
      url.pathname = '/xi'
      return finish(request, NextResponse.rewrite(url))
    }

    const clubSlug = CLUB_DOMAINS[hostname]
    if (clubSlug) {
      const url = request.nextUrl.clone()
      url.pathname = `/club-home/${clubSlug}`
      return finish(request, NextResponse.rewrite(url))
    }
  }

  // ── Supabase session refresh ───────────────────────────────────────────────
  // Must happen on every request so the session token stays fresh.
  // Cookie flags follow the request: HTTPS uses SameSite=None; Secure so the
  // SHIFTUP iframe can keep the signed-in session.
  let supabaseResponse = NextResponse.next({ request })
  const cookieOptions = sessionCookieOptions(requestIsHttps(request))

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions,
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, { ...options, ...cookieOptions })
          )
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()

  // ── Public routes — always accessible ─────────────────────────────────────
  if (PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return finish(request, supabaseResponse)
  }

  // ── Protected routes — redirect to login if not authenticated ─────────────
  // Stay inside the iframe: never bounce window.top / the SHIFTUP parent.
  if (!user) {
    const login = new URL('/login', request.url)
    if (requestIsShiftupEmbed(request)) {
      login.searchParams.set(SHIFTUP_EMBED_PARAM, SHIFTUP_EMBED_VALUE)
    }
    return finish(request, NextResponse.redirect(login))
  }

  return finish(request, supabaseResponse)
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
}
