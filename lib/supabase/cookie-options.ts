import { headers } from 'next/headers'
import { isHttpsRequest, sessionCookieOptions } from '@/lib/embed/shiftup'

/** Session cookie flags for the current request (HTTPS → SameSite=None; Secure). */
export async function requestSessionCookieOptions() {
  const h = await headers()
  const host = h.get('host') ?? ''
  const https = isHttpsRequest({
    forwardedProto: h.get('x-forwarded-proto'),
  }) || host.endsWith('the-xi.app')
  return sessionCookieOptions(https)
}
