// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The notification fragment (`#dsh-notify=...`) on a DSH page.
 *
 * The host builds the link; the page only decodes the target once at startup
 * and removes its own key. Other fragment parameters are preserved because a
 * future shell may use the fragment for routing.
 */

import { type ClickTarget, decodeTarget } from '../shared/target.ts'

/** Fragment key the host appends. */
export const DEEP_LINK_KEY = 'dsh-notify'

/** Tokenless browser notification link rooted at the page or worker's own origin. */
export function notificationLink(origin: string, wireTarget: string): string {
  return `${origin}/#${DEEP_LINK_KEY}=${encodeURIComponent(wireTarget)}`
}

/** Read and decode the target, or `null` when the fragment has none. */
export function readDeepLink(hash: string): ClickTarget | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (raw.length === 0) return null
  const value = new URLSearchParams(raw).get(DEEP_LINK_KEY)
  return value === null ? null : decodeTarget(value)
}

/** Remove only the plugin key, keeping the rest of the fragment. */
export function withoutDeepLink(hash: string): string {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  // Reserializing URLSearchParams rewrites route slashes, escapes and bare flags.
  const prefix = raw.startsWith('?') ? '?' : ''
  const fields = raw.slice(prefix.length).split('&')
  const kept = fields.filter((field) => {
    const key = field.split('=', 1)[0] ?? ''
    if (!key.includes('%')) return key !== DEEP_LINK_KEY
    try {
      return decodeURIComponent(key) !== DEEP_LINK_KEY
    } catch {
      return true
    }
  })
  if (fields.length === kept.length) return hash
  const rest = kept.join('&')
  return rest.length === 0 ? '' : `#${prefix}${rest}`
}
