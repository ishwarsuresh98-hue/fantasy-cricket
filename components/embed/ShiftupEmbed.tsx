'use client'

/**
 * Marks the document when The XI is running inside the SHIFTUP iframe.
 * Never navigates window.top — SHIFTUP owns the outer chrome.
 */
import { useEffect } from 'react'
import {
  SHIFTUP_EMBED_COOKIE,
  SHIFTUP_EMBED_PARAM,
  SHIFTUP_EMBED_VALUE,
  isShiftupEmbedValue,
} from '@/lib/embed/shiftup'

function framed(): boolean {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
}

function embedRequested(): boolean {
  const params = new URLSearchParams(window.location.search)
  if (isShiftupEmbedValue(params.get(SHIFTUP_EMBED_PARAM))) return true
  if (document.cookie.split(';').some((c) => c.trim().startsWith(`${SHIFTUP_EMBED_COOKIE}=${SHIFTUP_EMBED_VALUE}`))) {
    return true
  }
  return framed()
}

export default function ShiftupEmbed() {
  useEffect(() => {
    if (!embedRequested()) return

    const root = document.documentElement
    root.dataset.embed = SHIFTUP_EMBED_VALUE
    root.classList.add('xi-embed-shiftup')

    const https = window.location.protocol === 'https:'
    const parts = [
      `${SHIFTUP_EMBED_COOKIE}=${SHIFTUP_EMBED_VALUE}`,
      'Path=/',
      'Max-Age=2592000',
      https ? 'SameSite=None' : 'SameSite=Lax',
    ]
    if (https) {
      parts.push('Secure')
      parts.push('Partitioned')
    }
    document.cookie = parts.join('; ')

    // Hide any leftover "Back to SHIFTUP" chrome if a parent page injected it
    // into this document; SHIFTUP already shows its own sidebar and top bar.
    document.querySelectorAll('[data-shiftup-back], .shiftup-back-link').forEach((el) => {
      ;(el as HTMLElement).hidden = true
    })
  }, [])

  return null
}
