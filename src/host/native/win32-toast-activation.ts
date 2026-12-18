// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Activation URL handling for the Windows toast backend.
 *
 * The host issues an authenticated `/activate` URL. The toast itself launches
 * the GET `/click` landing page instead, so a real click reaches the host
 * through the default browser. These helpers validate the issued URL before it
 * enters the toast XML or the protocol forwarder's port file.
 */

import { join } from 'node:path'
import { ROUTE_PREFIX } from '../../shared/contract.ts'
import { ACTIVATION_URL_MAX, TOKEN_QUERY } from './win32-toast-config.ts'
import { hasInvalidXmlCharacter } from './win32-toast-xml.ts'

/**
 * Turn the host-issued activation URL into the toast's launch value.
 *
 * Windows 11 does not deliver a custom scheme from an unpackaged toast to the
 * registered protocol handler: a real click is a no-op even though
 * `Start-Process dsh-notify:...` works. The toast therefore opens the host's
 * `/click` landing page in the default browser (loopback for the default local
 * HTTP case; the host-issued origin for TLS or non-loopback binds); the host
 * decides whether to deliver to an attached page or redirect to the
 * authenticated deep link. `/click` is GET, unlike the POST-only `/activate`.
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
 * The loopback port of a final toast launch URL, or null when the launch is
 * not a loopback `/click` entry. Only such a launch may write the port the
 * protocol forwarder trusts; a non-loopback or `dsh://open` launch must not
 * leave an old port — or the port of a URL the origin check rejected — on disk.
 */
export function clickPort(launchUrl: string | null): number | null {
  if (launchUrl === null) return null
  let url: URL
  try {
    url = new URL(launchUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return null
  if (url.username !== '' || url.password !== '' || url.hash !== '') return null
  if (url.pathname !== `${ROUTE_PREFIX}/click`) return null
  if (!TOKEN_QUERY.test(url.search)) return null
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
