/**
 * Server-side API key authentication for SHIFTUP → The XI integration.
 *
 * These endpoints are called server-to-server from SHIFTUP (formerly
 * ClubPulse), not from a browser session.  They authenticate via a shared
 * secret in the Authorization header:  Authorization: Bearer <XI_API_KEY>
 *
 * proxy.ts lets /api/xi/* through without a login redirect, so EVERY route
 * handler under app/api/xi must call verifyXiApiKey() first.
 *
 * Never import this in client components — the key must stay server-side.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'

/** Constant-time string compare. Hashing first makes the lengths equal, so
 *  neither the content nor the length of the real key leaks through timing. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

export function verifyXiApiKey(req: NextRequest): NextResponse | null {
  const apiKey = process.env.XI_API_KEY
  if (!apiKey) {
    console.error('[xi/auth] XI_API_KEY env var is not set')
    return NextResponse.json({ error: 'Service misconfigured' }, { status: 500 })
  }

  const authHeader = req.headers.get('Authorization') ?? ''
  const token = /^Bearer /i.test(authHeader) ? authHeader.slice(7).trim() : ''

  if (!token || !safeEqual(token, apiKey)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // null means "auth passed"
  return null
}
