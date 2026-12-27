// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Activation URL handling for the Windows toast backend.
 *
 * Web launches GET `/click` in the browser. A Desktop button uses a pinned
 * loopback origin and an opaque ticket for POST `/activate`, independently
 * of the body gesture that only raises the desktop shell.
 */

import { join } from 'node:path'
import { ROUTE_PREFIX } from '../../shared/contract.ts'
import { ACTIVATION_URL_MAX, TOKEN_QUERY } from './win32-toast-config.ts'
import { hasInvalidXmlCharacter } from './win32-toast-xml.ts'

/**
 * Turn the host-issued activation URL into the toast's launch value.
 *
 * Windows 11 can ignore a custom scheme on the body of an unpackaged toast:
 * a real click can be a no-op even though
 * `Start-Process dsh-notify:...` works. Web toasts therefore open the host's
 * `/click` landing page in the default browser. The host redirects that tab
 * to the target without credentials. Desktop never uses this redirect.
 */
export function toastLaunch(activationUrl: string, allowedOrigin?: string): string | null {
  if (activationUrl.length === 0 || activationUrl.length > ACTIVATION_URL_MAX) return null
  if (hasInvalidXmlCharacter(activationUrl)) return null
  if (activationUrl === 'dsh://open') return activationUrl
  let url: URL
  try {
    url = new URL(activationUrl)
  } catch {
    return null
  }
  if (allowedOrigin === undefined) {
    // Standalone callers/tests retain the historical loopback-only contract.
    if (!isLoopbackUrl(url, `${ROUTE_PREFIX}/activate`)) return null
  } else {
    let origin: URL
    try {
      origin = new URL(allowedOrigin)
    } catch {
      return null
    }
    if (
      (origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
      url.protocol !== origin.protocol ||
      url.origin !== origin.origin
    ) {
      return null
    }
    if (!hasActivationPath(url)) return null
  }
  url.pathname = `${ROUTE_PREFIX}/click`
  return url.toString()
}

function hasActivationPath(url: URL): boolean {
  if (url.username !== '' || url.password !== '') return false
  if (url.hash !== '') return false
  if (url.pathname !== `${ROUTE_PREFIX}/activate`) return false
  // The click route accepts only the token; extra parameters would make the
  // toast launch disagree with the host's parsed request.
  return TOKEN_QUERY.test(url.search)
}

function isLoopbackUrl(url: URL, pathname: string): boolean {
  if (url.protocol !== 'http:') return false
  if (url.hostname !== '127.0.0.1') return false
  // Any loopback port is valid; an empty port is the default HTTP port.
  if (url.username !== '' || url.password !== '') return false
  if (url.hash !== '') return false
  if (url.pathname !== pathname) return false
  // The click route accepts only the token; extra parameters would make the
  // toast launch disagree with the host's parsed request.
  return TOKEN_QUERY.test(url.search)
}

/**
 * The loopback port a toast click targets, or null when the URL is not one the
 * click handler accepts. The port is recorded for the protocol forwarder so a
 * hostile `dsh-notify:` link cannot choose its own target.
 */
export function activationPort(activationUrl: string): number | null {
  let url: URL
  try {
    url = new URL(activationUrl)
  } catch {
    return null
  }
  if (!isLoopbackUrl(url, `${ROUTE_PREFIX}/activate`)) return null
  return url.port === '' ? 80 : Number(url.port)
}

/**
 * Where this process records the port it listens on for the protocol
 * forwarder. Null on hosts without a Windows profile.
 */
export function windowsActivationPortFile(): string | null {
  const base = process.env.LOCALAPPDATA
  if (base === undefined || base === '') return null
  return join(base, 'dsh-desktop-notify', 'activate-port')
}

/** The optional Desktop action is distinct from both Web launch and shell focus. */
export function desktopActionPort(uri: string, origin: string): number | null {
  if (
    !/^dsh-notify:http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/dnotify\/activate\?t=ddnw1\.[0-9a-f]{32}$/.test(
      uri,
    )
  )
    return null
  const url = uri.slice('dsh-notify:'.length)
  const port = activationPort(url)
  if (port === null || port === 80 || origin !== `http://127.0.0.1:${port}`) return null
  return port
}
