'use client'

/**
 * Mounts in layout.tsx and handles one-time service worker registration.
 * Renders nothing — pure side-effect component.
 */
import { useEffect } from 'react'

export default function PWARegister() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return
    // Service workers inside a cross-site SHIFTUP iframe are unreliable and
    // can intercept navigations; skip registration when framed.
    try {
      if (window.self !== window.top) return
    } catch {
      return
    }

    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((reg) => {
        console.log('[SW] Registered:', reg.scope)
      })
      .catch((err) => {
        console.warn('[SW] Registration failed:', err)
      })
  }, [])

  return null
}
