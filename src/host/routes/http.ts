// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * HTTP helpers shared by every route.
 *
 * Responses carry the same defensive headers, problems use RFC 9457, and the
 * body reader refuses anything past the protocol ceiling before parsing it.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  LIMITS,
  PROBLEM_BASE,
  PROBLEM_CODES,
  type Problem,
  type ProblemCode,
} from '../../shared/contract.ts'

/** Apply the headers every dynamic response carries. */
export function applyCommonHeaders(res: ServerResponse): void {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
}

/** Send a JSON response. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  applyCommonHeaders(res)
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(body)
}

/** Send one RFC 9457 problem. */
export function sendProblem(
  res: ServerResponse,
  code: ProblemCode,
  detail: string,
  instance: string,
): void {
  const meta = PROBLEM_CODES[code]
  const problem: Problem = {
    type: `${PROBLEM_BASE}${code}`,
    title: meta.title,
    status: meta.status,
    detail,
    instance,
  }
  const body = JSON.stringify(problem)
  res.statusCode = meta.status
  applyCommonHeaders(res)
  res.setHeader('content-type', 'application/problem+json; charset=utf-8')
  res.end(body)
}

/** Send a bodyless response with the common headers. */
export function sendEmpty(res: ServerResponse, status: number): void {
  res.statusCode = status
  applyCommonHeaders(res)
  res.end()
}

/** Send 405 with the one method a route accepts. */
export function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.statusCode = 405
  applyCommonHeaders(res)
  res.setHeader('allow', allow)
  res.end()
}

/** Read one header value; Node lowercases incoming names. */
export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** Method check that tolerates a missing method (never matches). */
export function isMethod(req: IncomingMessage, method: string): boolean {
  return req.method === method
}

/** Request URL resolved against a placeholder origin; only path/query are read. */
export function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(String(req.url), 'http://placeholder.invalid')
  } catch {
    return new URL('/', 'http://placeholder.invalid')
  }
}

/** Whether the request declares itself as this plugin's own script. */
export function hasClientHeader(req: IncomingMessage): boolean {
  return headerValue(req, CLIENT_HEADER) === CLIENT_HEADER_VALUE
}

/**
 * Same-origin check for data routes.
 *
 * A missing `Origin` is accepted (same-origin GETs may omit it); a present but
 * different origin, or `Sec-Fetch-Site: cross-site`, is rejected. The
 * webserver's configured origin is accepted in addition to the request Host:
 * a reverse proxy may rewrite Host while the browser still sends the public
 * origin.
 */
export function isSameOrigin(req: IncomingMessage, allowedOrigin?: string): boolean {
  if (headerValue(req, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerValue(req, 'origin')
  if (origin === undefined || origin === '') return true
  const host = headerValue(req, 'host')
  if (host !== undefined && host !== '') {
    if (origin === `http://${host}` || origin === `https://${host}`) return true
  }
  if (allowedOrigin !== undefined) {
    try {
      if (origin === new URL(allowedOrigin).origin) return true
    } catch {
      // An unavailable webserver origin falls back to the Host comparison.
    }
  }
  return false
}

/** Whether the body declares JSON as its media type. */
export function isJsonContentType(req: IncomingMessage): boolean {
  const value = headerValue(req, 'content-type')
  return value !== undefined && value.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
}

/**
 * Whether this request reached the host from the same machine.
 *
 * The Firefox profile and restart target live on the DSH host, so a browser
 * connecting from another device must not edit them. A proxy header is treated
 * as remote even when the proxy itself connects over loopback: the forwarded
 * request did not necessarily originate here.
 */
export function isLoopbackRequest(req: IncomingMessage): boolean {
  // Any forwarding signal means the loopback peer may be a proxy, not the
  // browser. `X-Forwarded-For` is the common case; `Forwarded`, `X-Real-IP`
  // and the other `X-Forwarded-*` fields must not be ignored just because a
  // particular proxy omits XFF. SSH tunnels cannot be distinguished here and
  // are intentionally documented as trusted local-equivalent access.
  if (
    Object.keys(req.headers).some(
      (name) => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'),
    )
  ) {
    return false
  }
  const address = req.socket.remoteAddress
  if (address === undefined) return false
  if (address === '::1' || address === '127.0.0.1') return true
  return address.startsWith('127.') || address.startsWith('::ffff:127.')
}

/** A page is local only with both loopback transport and a loopback authority. */
export function isDirectHostRequest(req: IncomingMessage): boolean {
  if (!isLoopbackRequest(req)) return false
  const authority = headerValue(req, 'host')
  if (authority === undefined || /[\s\\/?#@%]/.test(authority)) return false
  try {
    const { hostname } = new URL(`http://${authority}`)
    const privateName = (name: string): boolean =>
      name === 'localhost' || name === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(name)
    const origin = headerValue(req, 'origin')
    return privateName(hostname) && (origin === undefined || privateName(new URL(origin).hostname))
  } catch {
    return false
  }
}

/** A body read outcome. */
export type BodyRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'too-large' | 'unreadable' }

/**
 * Collect a bounded UTF-8 body. The stream is drained after an overflow so the
 * refusal is a readable response instead of a socket reset.
 */
export function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number = LIMITS.requestBodyBytes,
): Promise<BodyRead> {
  return new Promise<BodyRead>((resolve) => {
    // aborted/destroyed/close may already have fired before this function is
    // called (a dropped client, a connection closed while the handler was
    // busy). No later event will arrive on such a stream, so waiting for one
    // would hang the response forever.
    if (req.aborted || req.destroyed || req.readableEnded) {
      resolve({ ok: false, reason: 'unreadable' })
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
    }
    const settle = (value: BodyRead): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const releaseDrained = (): void => {
      if (!settled) return
      cleanup()
    }
    const onData = (chunk: Buffer): void => {
      if (settled) return
      size += chunk.byteLength
      if (size > maxBytes) {
        // Resolve now so the 413 can be written, but keep the error and
        // lifecycle listeners attached until the remaining body ends or the
        // connection closes. Removing them at the moment of refusal would
        // leave an actively draining request with no error listener.
        settled = true
        req.off('data', onData)
        resolve({ ok: false, reason: 'too-large' })
        req.resume()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = (): void => {
      if (settled) {
        releaseDrained()
        return
      }
      settle({ ok: true, text: Buffer.concat(chunks, size).toString('utf8') })
    }
    const onError = (): void => {
      if (settled) {
        releaseDrained()
        return
      }
      settle({ ok: false, reason: 'unreadable' })
    }
    const onAborted = (): void => {
      if (settled) {
        releaseDrained()
        return
      }
      settle({ ok: false, reason: 'unreadable' })
    }
    const onClose = (): void => {
      if (settled) {
        releaseDrained()
        return
      }
      settle({ ok: false, reason: 'unreadable' })
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

/** Parse a JSON body; a non-JSON body is a validation failure, not an exception. */
export function parseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}
