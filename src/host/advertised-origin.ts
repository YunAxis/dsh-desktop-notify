// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The origin browsers actually use, as opposed to the bind-address origin.
 *
 * `webServer.getOrigin()` describes this host's listener. Behind a root HTTP(S)
 * proxy that rewrites Host, the browser's `Origin` header is the advertised
 * public URL instead. DSH exposes that value through `webApp` (or the
 * `webStartup` command-line values); fall back to the bind origin when no
 * public URL is configured.
 */

function originOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** Whether an HTTP(S) URL names a loopback authority. */
export function isLoopbackHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === 'localhost' ||
        url.hostname === '[::1]' ||
        /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
    )
  } catch {
    return false
  }
}

function allowsRemoteAuthorities(connection: unknown): boolean {
  return (
    typeof connection === 'object' &&
    connection !== null &&
    'allowsRemoteAuthorities' in connection &&
    connection.allowsRemoteAuthorities === true
  )
}

/**
 * Only an affirmative result permits a local action. During startup the host
 * can load plugins before binding its listener. A cold click can wait for it.
 */
export function localDeployment(
  bind: () => string,
  advertised: () => string,
  connection?: () => unknown,
): boolean | undefined {
  try {
    if (allowsRemoteAuthorities(connection?.())) return false
    let origin: string
    try {
      origin = bind()
    } catch {
      return undefined
    }
    if (!origin) return undefined
    return isLoopbackHttpOrigin(origin) && isLoopbackHttpOrigin(advertised())
  } catch {
    return false
  }
}

/** Resolve the browser-facing origin without trusting request headers. */
export function resolveBrowserOrigin(
  get: (name: string) => unknown,
  fallback: () => string,
): string {
  const webApp = get('webApp')
  if (typeof webApp === 'object' && webApp !== null && 'getAdvertisedUrl' in webApp) {
    const advertised = (webApp as { getAdvertisedUrl?: unknown }).getAdvertisedUrl
    if (typeof advertised === 'function') {
      try {
        const value = (advertised as () => unknown).call(webApp)
        const origin = originOf(value)
        if (origin !== null) return origin
      } catch {
        // The bundle may not be ready yet; try the other advertised source.
      }
    }
  }

  const startup = get('webStartup')
  if (typeof startup === 'object' && startup !== null && 'publicUrl' in startup) {
    const origin = originOf((startup as { publicUrl?: unknown }).publicUrl)
    if (origin !== null) return origin
  }

  return fallback()
}
