import { createBrowserClient } from '@supabase/ssr'
import { sessionCookieOptions } from '@/lib/embed/shiftup'

export function createClient() {
  const https = typeof window !== 'undefined' && window.location.protocol === 'https:'
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookieOptions: sessionCookieOptions(https) },
  )
}
